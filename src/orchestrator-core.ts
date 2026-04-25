/**
 * Orchestrator Core (API-45 refactor)
 *
 * All daemon-shaped logic shared between the two orchestrator entrypoints:
 *   - server-orchestrator-daemon.ts — daemon-only, no MCP, single-instance, run by launchd
 *   - server-orchestrator.ts        — MCP-mode wrapper for "operator chat" sessions
 *
 * Before this split, both modes were welded into one entrypoint and ANY
 * `claude` session that loaded the orchestrator from `.mcp.json` would
 * spawn a process whose "kill zombies" code took down a healthy peer
 * (e.g., the launchd-managed instance). See API-45 for the full diagnosis.
 *
 * What lives here:
 *   - Types: SessionEntry, TerminatedEntry, RegistryState, CrashRecord, ...
 *   - Persistence: registry.json, crash-history.json, restarts.log, events.jsonl
 *   - Event processing: processCallHome (call-home → registry side-effects + content)
 *   - Approval flow: handleApprovalEnvelope, relayApprovalResponse, decideTerminalStatus
 *   - HTTP entrypoint: createOrchestratorWebhookHandler — returns a Bun.serve-compatible fetch handler
 *
 * What does NOT live here:
 *   - `ResilientChannel` instantiation / MCP stdio (only needed for MCP-mode)
 *   - `OrchestratorWebhookTransport` class — MCP-mode wraps the handler
 *   - The "kill zombies" code — daemon-mode is single-instance by design (launchd-managed),
 *     and MCP-mode keeps the legacy behaviour for backwards compat in its own entrypoint.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { loadKey, sign as signBody, verify } from './auth/hmac.js'
import { TelegramTransport } from './telegram-transport.js'
import { SlackTransport } from './slack-transport.js'
import {
  PendingApprovals,
  type AuditLine,
  type OnResolvePayload,
} from '../../../../cli/claude-channels/src/services/pending-approvals.js'
import type { InboundEvent } from './types.js'

// ─── Types ──────────────────────────────────────────────────────────────────

export type TerminationReason =
  | 'user-exit'
  | 'supervisor-kill'
  | 'os-signal'
  | 'oom'
  | 'unknown'

export interface SessionEntry {
  sessionId: string
  name: string
  cwd: string
  webhookUrl: string
  port: number
  status: 'active' | 'idle' | 'ended'
  lastSummary: string | null
  registeredAt: string
  lastUpdateAt: string
  lastHeartbeatAt: string | null
  terminationReason?: TerminationReason
  webhookKey?: string
}

export interface TerminatedEntry {
  sessionId: string
  name: string
  reason: TerminationReason
  exitCode: number | null
  signal: string | null
  killedBy: string | null
  terminatedAt: string
}

export interface RegistryState {
  sessions: Record<string, SessionEntry>
  recentlyTerminated?: TerminatedEntry[]
  updatedAt: string
}

export type CrashClassification = 'expected' | 'unexpected' | 'oom' | 'killed-by-supervisor'

export interface CrashRecord {
  ts: number
  errStr: string
  exitCode: number
  signal: string | null
  classification: CrashClassification
}

export interface SessionCrashState {
  crashes: CrashRecord[]
  lastAlertAt: number | null
}

export interface CrashHistoryFile {
  sessions: Record<string, SessionCrashState>
  updatedAt?: string
}

export interface CallHomePayload {
  event: string
  sessionId: string
  name?: string
  cwd?: string
  port?: number
  webhookUrl?: string
  status?: string
  summary?: string
  question?: string
  options?: string[]
  timestamp?: string
  uptime_s?: number
  current_tool?: string
  last_tool_started_at?: string
  pid?: number
  reason?: string
  exitCode?: number | null
  signal?: string | null
  killedBy?: string | null
  webhookKey?: string
  errStr?: string
  classification?: CrashClassification
}

interface ApprovalRequestPayload {
  questionId: string
  sessionId: string
  question: string
  options: Array<{ id: string; label: string }>
  multiSelect: boolean
  timeoutMs?: number
  context?: string
}

interface ApprovalResponsePayload {
  questionId: string
  selected: string[]
  decidedBy: string
  decidedAt: string
  decision?: 'timeout'
}

export interface ApprovalRequestEnvelope {
  id: string
  from: string
  to: string
  type: 'approval-request'
  timestamp: string
  payload: ApprovalRequestPayload
}

export interface ApprovalResponseEnvelope {
  id: string
  from: string
  to: string
  type: 'approval-response'
  timestamp: string
  payload: ApprovalResponsePayload
}

// ─── Constants ──────────────────────────────────────────────────────────────

export const REGISTRY_DIR = join(homedir(), '.claude', 'channels', 'orchestrator')
export const REGISTRY_PATH = join(REGISTRY_DIR, 'registry.json')
export const ORCHESTRATOR_KEY_PATH = join(REGISTRY_DIR, 'key')
export const EVENTS_LOG_PATH = join(REGISTRY_DIR, 'events.jsonl')
export const CRASH_HISTORY_PATH = join(REGISTRY_DIR, 'crash-history.json')
export const TELEGRAM_INBOX_PATH = join(REGISTRY_DIR, 'telegram-inbox.jsonl')

export const RECENTLY_TERMINATED_CAP = 50
export const CRASH_HISTORY_MAX = 20
export const CRASH_LOOP_WINDOW_MS = 15 * 60 * 1000
export const CRASH_LOOP_THRESHOLD = 3
export const CRASH_LOOP_COOLDOWN_MS = 30 * 60 * 1000
export const STALE_THRESHOLD_MS = 30 * 60 * 1000

// ─── Module-level state ─────────────────────────────────────────────────────

const recentlyTerminated: TerminatedEntry[] = []

// ─── Audit stream ───────────────────────────────────────────────────────────

export function appendEventsLog(
  line: Record<string, unknown>,
  logPath: string = EVENTS_LOG_PATH,
): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, JSON.stringify(line) + '\n', { flag: 'a', mode: 0o644 })
  } catch {
    // Audit must never break the flow.
  }
}

// ─── Registry persistence ───────────────────────────────────────────────────

export function loadRegistry(): Map<string, SessionEntry> {
  try {
    const raw = readFileSync(REGISTRY_PATH, 'utf-8')
    const state = JSON.parse(raw) as RegistryState
    const map = new Map(Object.entries(state.sessions))
    for (const entry of map.values()) {
      if ((entry as Partial<SessionEntry>).lastHeartbeatAt === undefined) {
        entry.lastHeartbeatAt = null
      }
    }
    if (Array.isArray(state.recentlyTerminated)) {
      recentlyTerminated.length = 0
      recentlyTerminated.push(...state.recentlyTerminated)
      while (recentlyTerminated.length > RECENTLY_TERMINATED_CAP) {
        recentlyTerminated.shift()
      }
    }
    return map
  } catch {
    return new Map()
  }
}

export function saveRegistry(sessions: Map<string, SessionEntry>): void {
  mkdirSync(REGISTRY_DIR, { recursive: true })
  const state: RegistryState = {
    sessions: Object.fromEntries(sessions),
    recentlyTerminated: recentlyTerminated.slice(),
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(REGISTRY_PATH, JSON.stringify(state, null, 2))
}

export function getRecentlyTerminated(): readonly TerminatedEntry[] {
  return recentlyTerminated
}

function recordTerminated(entry: TerminatedEntry): void {
  recentlyTerminated.push(entry)
  while (recentlyTerminated.length > RECENTLY_TERMINATED_CAP) {
    recentlyTerminated.shift()
  }
}

// ─── Restart audit log ──────────────────────────────────────────────────────

export function appendRestartsLog(
  sessionId: string,
  kind: 'STARTED' | 'CRASH' | 'TERMINATED',
  details: Record<string, string | number | null | undefined>,
): void {
  try {
    const logPath = join(REGISTRY_DIR, 'sessions', sessionId, 'restarts.log')
    const ts = new Date().toISOString()
    const fmt = (v: string | number | null | undefined) =>
      v === null || v === undefined ? 'null' : String(v).replace(/\s+/g, ' ').slice(0, 500)
    const kvs = Object.entries(details)
      .map(([k, v]) => `${k}=${fmt(v)}`)
      .join(' ')
    const line = `[${ts}] ${kind}: ${kvs}\n`
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o755 })
    appendFileSync(logPath, line, { flag: 'a', mode: 0o644 })
  } catch {
    // Logging must never break a recovery flow.
  }
}

// ─── Crash history ──────────────────────────────────────────────────────────

export function loadCrashHistory(): CrashHistoryFile {
  try {
    const raw = readFileSync(CRASH_HISTORY_PATH, 'utf-8')
    const parsed = JSON.parse(raw) as CrashHistoryFile
    return { sessions: parsed.sessions ?? {}, updatedAt: parsed.updatedAt }
  } catch {
    return { sessions: {} }
  }
}

export function saveCrashHistory(file: CrashHistoryFile): void {
  try {
    mkdirSync(dirname(CRASH_HISTORY_PATH), { recursive: true })
    writeFileSync(
      CRASH_HISTORY_PATH,
      JSON.stringify({ ...file, updatedAt: new Date().toISOString() }, null, 2),
    )
  } catch {
    // Crash recovery must never block on a logging failure.
  }
}

export function countRecentCrashes(state: SessionCrashState, nowMs: number): number {
  const windowStart = nowMs - CRASH_LOOP_WINDOW_MS
  return state.crashes.filter((c) => c.ts >= windowStart).length
}

export function shouldFireAlert(state: SessionCrashState, nowMs: number): boolean {
  if (countRecentCrashes(state, nowMs) < CRASH_LOOP_THRESHOLD) return false
  if (state.lastAlertAt !== null) {
    const cooldownEnd = state.lastAlertAt + CRASH_LOOP_COOLDOWN_MS
    if (nowMs < cooldownEnd) return false
  }
  return true
}

export function recordCrashAndCheckAlert(
  sessionId: string,
  record: CrashRecord,
): { recentCount: number; alertFired: boolean } {
  const file = loadCrashHistory()
  const state: SessionCrashState = file.sessions[sessionId] ?? { crashes: [], lastAlertAt: null }
  state.crashes.push(record)
  if (state.crashes.length > CRASH_HISTORY_MAX) {
    state.crashes = state.crashes.slice(-CRASH_HISTORY_MAX)
  }
  const nowMs = record.ts || Date.now()
  const recentCount = countRecentCrashes(state, nowMs)
  let alertFired = false
  if (shouldFireAlert(state, nowMs)) {
    state.lastAlertAt = nowMs
    alertFired = true
  }
  file.sessions[sessionId] = state
  saveCrashHistory(file)
  return { recentCount, alertFired }
}

// ─── Stale-prune ────────────────────────────────────────────────────────────

export function pruneStale(
  sessions: Map<string, SessionEntry>,
  heartbeatIntervalMs: number = 60_000,
): string[] {
  const threshold = Math.max(STALE_THRESHOLD_MS, 3 * heartbeatIntervalMs)
  const now = Date.now()
  const pruned: string[] = []
  for (const [id, entry] of sessions) {
    const lastSeen = new Date(entry.lastUpdateAt).getTime()
    if (now - lastSeen > threshold) {
      pruned.push(`${entry.name} (${id.slice(0, 8)})`)
      sessions.delete(id)
    }
  }
  if (pruned.length > 0) saveRegistry(sessions)
  return pruned
}

// ─── Call-home processor ────────────────────────────────────────────────────

/**
 * Process a call-home payload. Mutates the sessions map in place; returns:
 *   - string  → human-readable content for the orchestrator's MCP context (MCP-mode forwards)
 *   - null    → SUPPRESS the MCP fan-out entirely (heartbeats, crashes, terminations; NFR3)
 */
export function processCallHome(
  sessions: Map<string, SessionEntry>,
  payload: CallHomePayload,
): string | null {
  const now = payload.timestamp || new Date().toISOString()

  switch (payload.event) {
    case 'SessionStart': {
      const existing = sessions.get(payload.sessionId)
      if (existing && (payload.port || 0) > 0 && existing.port === 0) {
        existing.port = payload.port!
        existing.webhookUrl = payload.webhookUrl || ''
        existing.lastUpdateAt = now
        if (payload.name && payload.name !== 'unknown') existing.name = payload.name
        if (payload.webhookKey) existing.webhookKey = payload.webhookKey
        saveRegistry(sessions)
        return `[SESSION UPDATED] ${existing.name} (${payload.sessionId.slice(0, 8)}) — webhook: ${existing.webhookUrl}`
      }
      const entry: SessionEntry = {
        sessionId: payload.sessionId,
        name: payload.name || 'unnamed',
        cwd: payload.cwd || '',
        webhookUrl: payload.webhookUrl || '',
        port: payload.port || 0,
        status: 'active',
        lastSummary: null,
        registeredAt: now,
        lastUpdateAt: now,
        lastHeartbeatAt: null,
        ...(payload.webhookKey ? { webhookKey: payload.webhookKey } : {}),
      }
      sessions.set(payload.sessionId, entry)
      saveRegistry(sessions)
      appendRestartsLog(payload.sessionId, 'STARTED', {
        name: entry.name,
        cwd: entry.cwd,
        pid: payload.pid ?? null,
      })
      return `[SESSION STARTED] ${entry.name} (${payload.sessionId.slice(0, 8)}) in ${entry.cwd}${entry.webhookUrl ? ` — webhook: ${entry.webhookUrl}` : ''}`
    }

    case 'Stop': {
      const existing = sessions.get(payload.sessionId)
      if (existing) {
        existing.status = 'idle'
        existing.lastSummary = payload.summary || null
        existing.lastUpdateAt = now
        if (payload.name && payload.name !== 'unknown' && payload.name !== '') {
          existing.name = payload.name
        }
        saveRegistry(sessions)
        return `[SESSION IDLE] ${existing.name} (${payload.sessionId.slice(0, 8)}) — ${payload.summary || 'no summary'}`
      }
      const late: SessionEntry = {
        sessionId: payload.sessionId,
        name: 'unknown (late)',
        cwd: '',
        webhookUrl: '',
        port: 0,
        status: 'idle',
        lastSummary: payload.summary || null,
        registeredAt: now,
        lastUpdateAt: now,
        lastHeartbeatAt: null,
      }
      sessions.set(payload.sessionId, late)
      saveRegistry(sessions)
      return `[SESSION IDLE] ${payload.sessionId.slice(0, 8)} (late registration) — ${payload.summary || 'no summary'}`
    }

    case 'NeedsHumanInput': {
      const waiting = sessions.get(payload.sessionId)
      if (waiting) {
        waiting.status = 'idle'
        waiting.lastSummary = `⏳ WAITING: ${payload.question || payload.summary || 'needs input'}`
        waiting.lastUpdateAt = now
        if (payload.name && payload.name !== 'unknown' && payload.name !== '') {
          waiting.name = payload.name
        }
        saveRegistry(sessions)
      }
      const sessionName = waiting?.name || payload.name || payload.sessionId.slice(0, 8)
      const question = payload.question || payload.summary || 'No details provided'
      const options = payload.options?.length
        ? `\nOptions: ${payload.options.join(' | ')}`
        : ''
      return `[🚨 SESSION NEEDS INPUT] ${sessionName} (${payload.sessionId.slice(0, 8)}): ${question}${options}`
    }

    case 'Heartbeat': {
      const existing = sessions.get(payload.sessionId)
      if (existing) {
        existing.lastHeartbeatAt = now
        saveRegistry(sessions)
      }
      return null
    }

    case 'SessionEnd': {
      const ending = sessions.get(payload.sessionId)
      const name = ending?.name || payload.name || payload.sessionId.slice(0, 8)
      sessions.delete(payload.sessionId)
      recordTerminated({
        sessionId: payload.sessionId,
        name,
        reason: 'unknown',
        exitCode: null,
        signal: null,
        killedBy: null,
        terminatedAt: now,
      })
      appendRestartsLog(payload.sessionId, 'TERMINATED', {
        reason: 'unknown',
        exitCode: null,
        signal: null,
        killedBy: null,
      })
      saveRegistry(sessions)
      return `[SESSION ENDED] ${name}`
    }

    case 'Crash': {
      const exitCode = payload.exitCode ?? 0
      const signal = payload.signal ?? null
      const errStr = (payload.errStr || '').slice(0, 2000)
      const classification: CrashClassification = payload.classification || 'unexpected'
      const tsMs = Date.parse(now) || Date.now()
      const record: CrashRecord = { ts: tsMs, exitCode, signal, errStr, classification }
      const { recentCount, alertFired } = recordCrashAndCheckAlert(payload.sessionId, record)
      appendRestartsLog(payload.sessionId, 'CRASH', {
        exitCode,
        signal,
        classification,
        recent_count: recentCount,
        err: errStr.slice(0, 200),
      })
      appendEventsLog({
        ts: now,
        type: 'crash',
        sessionId: payload.sessionId,
        exitCode,
        signal,
        errStr: errStr.slice(0, 500),
        recent_count: recentCount,
        alert_fired: alertFired,
      })
      if (alertFired) {
        const sessionName =
          sessions.get(payload.sessionId)?.name ||
          payload.name ||
          payload.sessionId.slice(0, 8)
        console.error(
          `[orchestrator] 🚨 CRASH-LOOP ALERT: ${sessionName} (${payload.sessionId.slice(0, 8)}) — ${recentCount} crashes in 15min. ` +
            `Last error: ${errStr.slice(0, 300)}. Next alert in 30 min.`,
        )
        appendEventsLog({
          ts: now,
          type: 'crash-loop-alert',
          sessionId: payload.sessionId,
          name: sessionName,
          recent_count: recentCount,
        })
      }
      return null
    }

    case 'SessionTerminated': {
      const ending = sessions.get(payload.sessionId)
      const name = ending?.name || payload.name || payload.sessionId.slice(0, 8)
      const reason = (payload.reason as TerminationReason) || 'unknown'
      const exitCode = payload.exitCode ?? null
      const signal = payload.signal ?? null
      const killedBy = payload.killedBy ?? null

      recordTerminated({
        sessionId: payload.sessionId,
        name,
        reason,
        exitCode,
        signal,
        killedBy,
        terminatedAt: now,
      })
      if (ending) {
        sessions.delete(payload.sessionId)
      }
      appendRestartsLog(payload.sessionId, 'TERMINATED', { reason, exitCode, signal, killedBy })
      saveRegistry(sessions)
      return null
    }

    default:
      return `[UNKNOWN EVENT] ${payload.event} from ${payload.sessionId}`
  }
}

// ─── Approval flow ──────────────────────────────────────────────────────────

export function isApprovalRequest(env: Record<string, unknown>): boolean {
  if (env.type !== 'approval-request') return false
  const p = env.payload as Record<string, unknown> | undefined
  if (!p) return false
  return (
    typeof p.questionId === 'string' &&
    typeof p.sessionId === 'string' &&
    typeof p.question === 'string' &&
    Array.isArray(p.options) &&
    typeof p.multiSelect === 'boolean'
  )
}

export function isApprovalResponse(env: Record<string, unknown>): boolean {
  if (env.type !== 'approval-response') return false
  const p = env.payload as Record<string, unknown> | undefined
  if (!p) return false
  return (
    typeof p.questionId === 'string' &&
    Array.isArray(p.selected) &&
    typeof p.decidedBy === 'string' &&
    typeof p.decidedAt === 'string'
  )
}

/**
 * Map a successful resolve's selected[] back to a terminal status.
 * `'denied'` only when explicitly `selected === ['deny']`; everything
 * else folds to `'approved'`.
 */
export function decideTerminalStatus(selected: string[]): 'approved' | 'denied' {
  if (selected.length === 1 && selected[0] === 'deny') return 'denied'
  return 'approved'
}

/** POST the approval-response envelope back to the originating session. */
async function relayApprovalResponse(
  sessions: Map<string, SessionEntry>,
  payload: OnResolvePayload,
): Promise<void> {
  const session = sessions.get(payload.sessionId)
  if (!session?.webhookUrl) {
    appendEventsLog({
      event: 'approval-relay-skipped',
      reason: 'session-gone',
      questionId: payload.envelope.payload.questionId,
      sessionId: payload.sessionId,
      timestamp: new Date().toISOString(),
    })
    return
  }
  const body = JSON.stringify(payload.envelope)
  const sig = signBody(payload.webhookKey, body)
  try {
    const res = await fetch(payload.replyToWebhook, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-id': 'orchestrator',
        'x-chat-id': 'session',
        'x-sender-sig': sig,
      },
      body,
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) {
      console.error(
        `[orchestrator] approval-response relay → ${payload.replyToWebhook} HTTP ${res.status}`,
      )
    }
  } catch (err) {
    console.error(`[orchestrator] approval-response relay failed: ${err}`)
  }
}

export interface ApprovalDispatchers {
  outboundTelegram: TelegramTransport | null
  outboundSlack: SlackTransport | null
  telegramDefaultChatId: string | null
  slackDefaultChannel: string | null
}

/**
 * Build outbound transports from process.env. Returns null entries when the
 * relevant token(s) are missing — `handleApprovalEnvelope` then skips that
 * dispatch path silently.
 */
export function buildApprovalDispatchers(
  pendingApprovals: PendingApprovals,
): ApprovalDispatchers {
  let outboundTelegram: TelegramTransport | null = null
  let outboundSlack: SlackTransport | null = null

  if (process.env.TELEGRAM_BOT_TOKEN) {
    try {
      outboundTelegram = new TelegramTransport(
        process.env.TELEGRAM_BOT_TOKEN,
        undefined,
        { pendingApprovals },
      )
    } catch (err) {
      console.error(`[orchestrator] could not init Telegram transport: ${err}`)
    }
  }

  if (process.env.SLACK_BOT_TOKEN && process.env.SLACK_APP_TOKEN) {
    try {
      outboundSlack = new SlackTransport(
        process.env.SLACK_BOT_TOKEN,
        process.env.SLACK_APP_TOKEN,
        undefined,
        { pendingApprovals },
      )
    } catch (err) {
      console.error(`[orchestrator] could not init Slack transport: ${err}`)
    }
  }

  return {
    outboundTelegram,
    outboundSlack,
    telegramDefaultChatId: process.env.TELEGRAM_DEFAULT_CHAT_ID ?? null,
    slackDefaultChannel: process.env.SLACK_DEFAULT_CHANNEL ?? null,
  }
}

/**
 * Wire up `pendingApprovals` event handlers (resolve → relay back; audit → events.jsonl).
 * Idempotent: safe to call once per process.
 */
export function wirePendingApprovalsAudit(
  sessions: Map<string, SessionEntry>,
  pendingApprovals: PendingApprovals,
): void {
  pendingApprovals.onResolve((payload) => {
    void relayApprovalResponse(sessions, payload)
    appendEventsLog({
      event: 'approval-status',
      questionId: payload.envelope.payload.questionId,
      sessionId: payload.sessionId,
      terminalStatus:
        payload.trigger === 'timeout'
          ? 'timeout'
          : decideTerminalStatus(payload.envelope.payload.selected),
      timestamp: new Date().toISOString(),
    })
  })

  pendingApprovals.onAudit((line: AuditLine) => {
    switch (line.kind) {
      case 'request-stored':
        appendEventsLog({
          event: 'approval-request',
          questionId: line.questionId,
          sessionId: line.sessionId,
          timestamp: new Date().toISOString(),
        })
        return
      case 'dropped-dedup':
        appendEventsLog({
          event: 'approval-status',
          questionId: line.questionId,
          terminalStatus: 'dropped-dedup',
          timestamp: new Date().toISOString(),
        })
        return
      case 'dropped-unknown':
        appendEventsLog({
          event: 'approval-status',
          questionId: line.questionId,
          terminalStatus: 'dropped-unknown',
          timestamp: new Date().toISOString(),
        })
        return
      case 'dropped-no-key':
        appendEventsLog({
          event: 'approval-status',
          questionId: line.questionId,
          sessionId: line.sessionId,
          terminalStatus: 'dropped-no-key',
          timestamp: new Date().toISOString(),
        })
        return
      case 'resolved':
      case 'timeout':
        return
    }
  })
}

export async function handleApprovalEnvelope(
  sessions: Map<string, SessionEntry>,
  pendingApprovals: PendingApprovals,
  dispatchers: ApprovalDispatchers,
  env: Record<string, unknown>,
): Promise<{ status: number; message: string }> {
  if (isApprovalRequest(env)) {
    const req = (env as unknown as ApprovalRequestEnvelope).payload
    const session = sessions.get(req.sessionId)
    if (!session) {
      console.error(
        `[orchestrator] approval-request dropped: session ${req.sessionId} not registered`,
      )
      appendEventsLog({
        event: 'approval-status',
        questionId: req.questionId,
        sessionId: req.sessionId,
        terminalStatus: 'dropped-no-key',
        timestamp: new Date().toISOString(),
      })
      return { status: 200, message: 'session not registered' }
    }
    if (!session.webhookKey) {
      console.error(
        `[orchestrator] approval-request dropped: session ${req.sessionId} has no webhookKey`,
      )
      appendEventsLog({
        event: 'approval-status',
        questionId: req.questionId,
        sessionId: req.sessionId,
        terminalStatus: 'dropped-no-key',
        timestamp: new Date().toISOString(),
      })
      return { status: 200, message: 'session has no webhookKey (legacy)' }
    }
    const stored = pendingApprovals.add(req, session.webhookUrl, session.webhookKey)
    if (!stored) {
      return { status: 200, message: 'duplicate questionId' }
    }
    if (dispatchers.outboundSlack && dispatchers.slackDefaultChannel) {
      try {
        await ensureStarted(dispatchers.outboundSlack, '_orchestratorStarted')
        await dispatchers.outboundSlack.dispatchApprovalRequest(dispatchers.slackDefaultChannel, {
          questionId: req.questionId,
          question: req.question,
          options: req.options,
          context: req.context,
        })
      } catch (err) {
        console.error(`[orchestrator] Slack dispatch failed: ${err}`)
      }
    }
    if (dispatchers.outboundTelegram && dispatchers.telegramDefaultChatId) {
      try {
        await ensureStarted(dispatchers.outboundTelegram, '_orchestratorStarted')
        await dispatchers.outboundTelegram.dispatchApprovalRequest(
          dispatchers.telegramDefaultChatId,
          {
            questionId: req.questionId,
            question: req.question,
            options: req.options,
            multiSelect: req.multiSelect,
            context: req.context,
          },
        )
      } catch (err) {
        console.error(`[orchestrator] Telegram dispatch failed: ${err}`)
      }
    }
    return { status: 200, message: 'approval-request stored' }
  }

  if (isApprovalResponse(env)) {
    const res = (env as unknown as ApprovalResponseEnvelope).payload
    const outcome = pendingApprovals.resolve(res.questionId, res.selected, res.decidedBy)
    if (outcome === 'duplicate') {
      pendingApprovals.recordDuplicate(res.questionId)
      return { status: 200, message: 'duplicate (already resolved)' }
    }
    if (outcome === 'unknown') {
      pendingApprovals.recordUnknown(res.questionId)
      return { status: 200, message: 'unknown questionId' }
    }
    return { status: 200, message: 'resolved' }
  }

  return { status: 400, message: 'malformed approval envelope' }
}

/**
 * Lazy-start a transport's polling. Idempotent across calls — uses a
 * symbol-keyed property on the instance so each transport tracks its own
 * "have we kicked off polling yet?" flag without us hand-rolling a Map.
 */
async function ensureStarted(
  transport: { start: () => Promise<void> } & Record<string, unknown>,
  flagKey: string,
): Promise<void> {
  if (transport[flagKey]) return
  ;(transport as Record<string, unknown>)[flagKey] = true
  try {
    await transport.start()
  } catch (err) {
    console.error(`[orchestrator] transport start failed: ${err}`)
    ;(transport as Record<string, unknown>)[flagKey] = false
  }
}

// ─── Webhook handler factory ────────────────────────────────────────────────

export interface WebhookHandlerOpts {
  /** Path to HMAC key file. Default: ORCHESTRATOR_KEY_PATH. */
  keyPath?: string
  /**
   * Optional callback invoked AFTER a call-home event has been processed and
   * formatted. MCP-mode passes a function that forwards to `ResilientChannel`'s
   * onEvent so the orchestrator session sees the event. Daemon-mode omits.
   */
  onEvent?: (event: InboundEvent) => void
  /** sessions Map shared with processCallHome. */
  sessions: Map<string, SessionEntry>
  /** PendingApprovals instance shared with the approval transports. */
  pendingApprovals: PendingApprovals
  /** Approval dispatchers built from env. */
  dispatchers: ApprovalDispatchers
}

/**
 * Build a Bun.serve-compatible fetch handler that implements the orchestrator's
 * complete inbound flow: HMAC verify → approval routing → call-home processing
 * → optional MCP forward.
 *
 * The returned handler is pure with respect to the inputs: no module-level
 * side-effects beyond what `processCallHome`/`handleApprovalEnvelope` already do.
 */
export function createOrchestratorWebhookHandler(
  opts: WebhookHandlerOpts,
): (req: Request) => Promise<Response> {
  const keyPath = opts.keyPath ?? ORCHESTRATOR_KEY_PATH
  let orchKey = loadKey(keyPath)
  let warnedNoKey = false

  if (orchKey === null && !warnedNoKey) {
    console.error(
      `[orchestrator-webhook] WARNING: no key file at ${keyPath}; accepting unsigned requests`,
    )
    warnedNoKey = true
  }

  return async function fetchHandler(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('POST only', { status: 405 })
    }

    const body = await req.text()
    if (!body.trim()) {
      return new Response('empty body', { status: 400 })
    }

    if (orchKey !== null) {
      const sig = req.headers.get('x-sender-sig') ?? ''
      if (!sig) {
        return new Response('unsigned request rejected', { status: 401 })
      }
      if (!verify(orchKey, body, sig)) {
        return new Response('invalid signature', { status: 401 })
      }
    }

    const url = new URL(req.url)
    const senderId = req.headers.get('x-sender-id') || 'anonymous'
    const chatId =
      req.headers.get('x-chat-id') || url.searchParams.get('chat_id') || 'default'

    let content = body
    let routing: Record<string, string> = {
      chat_id: chatId,
      path: url.pathname,
      method: req.method,
    }

    // Approval envelopes — checked BEFORE call-home so they don't get
    // mis-routed through the registry path.
    try {
      const maybeEnv = JSON.parse(body) as Record<string, unknown>
      if (
        maybeEnv &&
        (maybeEnv.type === 'approval-request' || maybeEnv.type === 'approval-response')
      ) {
        const result = await handleApprovalEnvelope(
          opts.sessions,
          opts.pendingApprovals,
          opts.dispatchers,
          maybeEnv,
        )
        return new Response(result.message, { status: result.status })
      }
    } catch {
      // Not JSON — fall through.
    }

    try {
      const payload = JSON.parse(body) as CallHomePayload
      if (payload.event && payload.sessionId) {
        const processed = processCallHome(opts.sessions, payload)
        // null = NFR3 "suppress MCP fan-out entirely" (heartbeats/crashes/terminations).
        if (processed === null) {
          return new Response('ok')
        }
        content = processed
        routing = {
          ...routing,
          source: 'call-home',
          session_id: payload.sessionId,
          event_type: payload.event,
          reply_to: payload.webhookUrl || '',
        }
      }
    } catch {
      // Not JSON or not call-home — keep raw body as content.
    }

    // Surface to MCP if a forward callback is provided. Daemon-mode skips this.
    if (opts.onEvent) {
      const event: InboundEvent = {
        externalId: req.headers.get('x-delivery-id') || `wh-${randomUUID().slice(0, 8)}`,
        senderId,
        content,
        routing,
        timestamp: new Date().toISOString(),
      }
      opts.onEvent(event)
    }

    return new Response('ok')
  }
}

// ─── Boot helper ────────────────────────────────────────────────────────────

/**
 * API-46 — Wire `onEvent` on a Telegram transport so inbound free-form text
 * (and voice/photo/etc) is persisted to a per-daemon inbox jsonl + events.jsonl
 * audit stream. Without this the transport's polling fires but `onEvent`
 * defaults to a no-op and messages fall on the floor.
 *
 * Persistence shape (one JSON object per line):
 *   {
 *     ts: ISO timestamp,
 *     senderId: telegram user id,
 *     senderName, senderUsername (best-effort),
 *     chatId,
 *     content: text or "(voice message)" / "(photo)" etc,
 *     filePath, fileName, extraFiles  (optional, when media)
 *   }
 *
 * Idempotent: safe to call once per process. Returns the inbox path for
 * caller logging.
 */
export function wireTelegramInbox(
  transport: { onEvent: (event: InboundEvent) => void } | null,
  inboxPath: string = TELEGRAM_INBOX_PATH,
): string | null {
  if (!transport) return null
  transport.onEvent = (event: InboundEvent) => {
    const line = {
      ts: event.timestamp,
      externalId: event.externalId,
      senderId: event.senderId,
      senderName: event.routing?.sender_name ?? '',
      senderUsername: event.routing?.sender_username ?? '',
      chatId: event.routing?.chat_id ?? '',
      content: event.content,
      ...(event.filePath ? { filePath: event.filePath } : {}),
      ...(event.fileName ? { fileName: event.fileName } : {}),
      ...(event.extraFiles?.length ? { extraFiles: event.extraFiles } : {}),
    }
    try {
      mkdirSync(dirname(inboxPath), { recursive: true })
      appendFileSync(inboxPath, JSON.stringify(line) + '\n', { flag: 'a', mode: 0o644 })
    } catch (err) {
      console.error(`[orchestrator] telegram inbox append failed: ${err}`)
    }
    appendEventsLog({
      type: 'telegram-inbound',
      ts: event.timestamp,
      senderId: event.senderId,
      senderName: line.senderName,
      chatId: line.chatId,
      contentPreview: event.content.slice(0, 120),
      hasFile: Boolean(event.filePath),
    })
    console.error(
      `[orchestrator-daemon] telegram inbound from ${line.senderName || line.senderId}: ${event.content.slice(0, 80)}`,
    )
  }
  return inboxPath
}

/**
 * One-call boot helper for both entrypoints. Loads registry, prunes stale
 * sessions, builds dispatchers, wires audit + telegram inbox, and force-starts
 * the Telegram transport when configured (so free-form text messages are
 * captured immediately, not lazily on first approval-request).
 *
 * Returns the bag of state both entrypoints need to wire up their HTTP listener.
 */
export function bootOrchestratorState(): {
  sessions: Map<string, SessionEntry>
  pendingApprovals: PendingApprovals
  dispatchers: ApprovalDispatchers
  telegramInboxPath: string | null
} {
  const sessions = loadRegistry()
  const pruned = pruneStale(sessions)
  if (pruned.length > 0) {
    console.error(`[orchestrator] Pruned ${pruned.length} stale sessions: ${pruned.join(', ')}`)
  }

  const pendingApprovals = new PendingApprovals()
  wirePendingApprovalsAudit(sessions, pendingApprovals)
  pendingApprovals.start()

  const dispatchers = buildApprovalDispatchers(pendingApprovals)

  // API-46 — wire telegram inbox + force-start polling so free-form text
  // messages are captured immediately. Without this, polling only kicks in
  // lazily on the first approval-request and free text is dropped.
  const telegramInboxPath = wireTelegramInbox(dispatchers.outboundTelegram)
  if (dispatchers.outboundTelegram && telegramInboxPath) {
    void dispatchers.outboundTelegram.start().catch((err) => {
      console.error(`[orchestrator] Telegram polling start failed: ${err}`)
    })
    console.error(`[orchestrator] Telegram inbox: ${telegramInboxPath}`)
  }

  return { sessions, pendingApprovals, dispatchers, telegramInboxPath }
}

/** Render the registry summary used in the MCP-mode instructions block. */
export function registryStatusLine(sessions: Map<string, SessionEntry>): string {
  const active = Array.from(sessions.values()).filter((s) => s.status !== 'ended')
  if (active.length === 0) return 'No active sessions currently registered.'
  return active
    .map(
      (s) =>
        `• ${s.name} (${s.sessionId.slice(0, 8)}) — ${s.status}${s.lastSummary ? ': ' + s.lastSummary.slice(0, 80) : ''}`,
    )
    .join('\n')
}
