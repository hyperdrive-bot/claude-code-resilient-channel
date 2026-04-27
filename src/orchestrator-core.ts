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
import { createConnection } from 'net'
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
  /**
   * API-47 — opt-in role marker. When set to 'orchestrator-chat', the daemon
   * forwards Telegram inbound messages to this session's webhookUrl so it
   * can act as the operator-chat consumer. Auto-spawned via tmux at boot.
   */
  role?: 'orchestrator-chat'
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
  /** API-47 — opt-in session role. 'orchestrator-chat' marks the session as
   *  the auto-spawned operator-chat consumer for forwarded Telegram messages. */
  role?: 'orchestrator-chat'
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
        if (payload.role) existing.role = payload.role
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
        ...(payload.role ? { role: payload.role } : {}),
      }
      sessions.set(payload.sessionId, entry)
      saveRegistry(sessions)
      appendRestartsLog(payload.sessionId, 'STARTED', {
        name: entry.name,
        cwd: entry.cwd,
        pid: payload.pid ?? null,
        ...(entry.role ? { role: entry.role } : {}),
      })
      return `[SESSION STARTED] ${entry.name} (${payload.sessionId.slice(0, 8)})${entry.role ? ` [${entry.role}]` : ''} in ${entry.cwd}${entry.webhookUrl ? ` — webhook: ${entry.webhookUrl}` : ''}`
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
        // API-54 — forward to orchestrator-chat for aggregation/decision
        void forwardSessionStopToOrchestratorChat(sessions, payload, 'Stop')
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
      void forwardSessionStopToOrchestratorChat(sessions, payload, 'Stop')
      return `[SESSION IDLE] ${payload.sessionId.slice(0, 8)} (late registration) — ${payload.summary || 'no summary'}`
    }

    case 'TaskCompleted': {
      // API-54 — sessão sinalizou que terminou + aguardando próxima instrução.
      // Sempre forward (sem heurística aqui — orchestrator-chat decide).
      const existing = sessions.get(payload.sessionId)
      if (existing) {
        existing.status = 'idle'
        existing.lastSummary = payload.summary
          ? `✅ DONE: ${payload.summary}`
          : '✅ DONE'
        existing.lastUpdateAt = now
        if (payload.name && payload.name !== 'unknown' && payload.name !== '') {
          existing.name = payload.name
        }
        saveRegistry(sessions)
      }
      void forwardSessionStopToOrchestratorChat(sessions, payload, 'TaskCompleted')
      const sessionName = existing?.name || payload.name || payload.sessionId.slice(0, 8)
      return `[✅ TASK DONE] ${sessionName} (${payload.sessionId.slice(0, 8)}) — ${payload.summary || 'awaiting next'}`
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
      // API-54 — forward to orchestrator-chat (already was forwarded via inbox
      // for Telegram inbound; now also explicit forward as session-stop event).
      void forwardSessionStopToOrchestratorChat(sessions, payload, 'NeedsHumanInput')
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

    // API-61 — `/admin/reload` endpoint. Forces the daemon to re-read
    // registry.json from disk and replace the in-memory session map.
    // External editors (watchdog, manual JSON injection) need this because
    // the daemon caches the registry once at boot and never re-reads.
    //
    // Auth: x-admin-key header matched against ORCH_ADMIN_KEY env var.
    // If the env var is unset, the endpoint is DISABLED (returns 403).
    // This is safer than auto-generating a default key. Checked here
    // BEFORE HMAC + body parsing because admin reloads have no body and
    // use a separate, simpler auth mechanism than the call-home HMAC flow.
    //
    // TODO(API-61 follow-up): saveRegistry() uses a plain writeFileSync
    // (orchestrator-core.ts:237) which is not atomic. There's a small race
    // window where /admin/reload could observe a partial JSON write and
    // fall through to the empty-Map fallback. Harden saveRegistry() with
    // a temp+rename pattern in a separate ticket.
    const adminUrl = new URL(req.url)
    if (adminUrl.pathname === '/admin/reload') {
      const expectedKey = process.env.ORCH_ADMIN_KEY
      const providedKey = req.headers.get('x-admin-key')
      if (!expectedKey || providedKey !== expectedKey) {
        return new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const fresh = loadRegistry()
      opts.sessions.clear()
      for (const [k, v] of fresh) opts.sessions.set(k, v)
      return new Response(JSON.stringify({ reloaded: opts.sessions.size }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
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

    // API-47 — `/telegram/send` proxy endpoint. Lets the orchestrator-chat
    // session (or any signed caller) ask the daemon to forward a message
    // to Telegram via the daemon's outbound transport. Body shape:
    //   { chatId: "8795666605", text: "olá" }
    if (url.pathname === '/telegram/send') {
      try {
        const payload = JSON.parse(body) as { chatId?: string | number; text?: string }
        if (!payload.chatId || typeof payload.text !== 'string') {
          return new Response('chatId + text required', { status: 400 })
        }
        const tg = opts.dispatchers.outboundTelegram
        if (!tg) {
          return new Response('telegram transport not configured', { status: 503 })
        }
        await tg.send(String(payload.chatId), payload.text)
        appendEventsLog({
          type: 'telegram-outbound',
          ts: new Date().toISOString(),
          chatId: String(payload.chatId),
          textPreview: payload.text.slice(0, 120),
          via: senderId,
        })
        return new Response('sent', { status: 200 })
      } catch (err) {
        console.error(`[orchestrator] /telegram/send failed: ${err}`)
        return new Response(`send failed: ${err}`, { status: 500 })
      }
    }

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

// ─── Orchestrator-chat session helpers (API-47) ─────────────────────────────

/**
 * TCP-probe a localhost port. Resolves true when a connection is accepted
 * within timeoutMs, false on refusal/timeout. Used to detect zombie registry
 * entries pointing at dead session-webhook ports.
 */
export function isPortAlive(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    if (!port || port <= 0) return resolve(false)
    const sock = createConnection({ port, host: '127.0.0.1', timeout: timeoutMs })
    let settled = false
    const finish = (alive: boolean) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(alive)
    }
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
    sock.once('timeout', () => finish(false))
  })
}

/**
 * Find the (single) registered orchestrator-chat session in the registry.
 * Returns null when no session has `role: 'orchestrator-chat'` yet.
 */
export function findOrchestratorChatSession(
  sessions: Map<string, SessionEntry>,
): SessionEntry | null {
  for (const entry of sessions.values()) {
    if (entry.role === 'orchestrator-chat' && entry.status !== 'ended') {
      return entry
    }
  }
  return null
}

/**
 * Find ALL registered, non-ended orchestrator-chat sessions in the registry.
 * Returns [] when no entry has `role: 'orchestrator-chat'` yet.
 *
 * Multiple entries can co-exist legitimately (parallel respawn races leave
 * stale + fresh side-by-side until the watchdog or eviction prunes the
 * stale one). findLiveOrchestratorChatSession iterates this list.
 */
export function findAllOrchestratorChatSessions(
  sessions: Map<string, SessionEntry>,
): SessionEntry[] {
  const matches: SessionEntry[] = []
  for (const entry of sessions.values()) {
    if (entry.role === 'orchestrator-chat' && entry.status !== 'ended') {
      matches.push(entry)
    }
  }
  return matches
}

/**
 * Like findAllOrchestratorChatSessions but TCP-probes each entry's port and
 * returns the first alive one. Evicts dead entries along the way (status →
 * 'ended', persisted) — guards against zombie registry entries left behind
 * by externally-killed tmux sessions (Marra ctrl-c'd the panel, OS reboot,
 * etc) that never sent SessionEnd.
 *
 * Side effect: when ALL entries are dead, kicks off a best-effort respawn so
 * the NEXT forward attempt will land on a fresh orchestrator-chat. The
 * current forward is dropped (caller logs the miss).
 *
 * API-63: previously this returned null after evicting the FIRST dead entry,
 * even when a fresh live entry existed in the registry — silently dropped
 * forwards every time the daemon left a stale entry behind.
 */
export async function findLiveOrchestratorChatSession(
  sessions: Map<string, SessionEntry>,
): Promise<SessionEntry | null> {
  const entries = findAllOrchestratorChatSessions(sessions)
  if (entries.length === 0) return null

  let evicted = 0
  for (const entry of entries) {
    const alive = await isPortAlive(entry.port)
    if (alive) {
      if (evicted > 0) saveRegistry(sessions)
      return entry
    }
    console.error(
      `[orchestrator] orchestrator-chat port ${entry.port} dead — evicting ${entry.sessionId.slice(0, 8)}`,
    )
    entry.status = 'ended'
    evicted++
  }

  // All entries dead — persist evictions, then kick respawn so the NEXT
  // forward attempt has a fresh target.
  if (evicted > 0) saveRegistry(sessions)
  console.error(
    `[orchestrator] no live orchestrator-chat after probing ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} — respawning`,
  )
  try {
    maybeSpawnOrchestratorChat()
  } catch (err) {
    console.error(`[orchestrator] respawn after zombie eviction failed: ${err}`)
  }
  return null
}

/**
 * POST a Telegram-inbound forward envelope to the orchestrator-chat session's
 * webhook so the live Claude session can react. Best-effort: failures (peer
 * down, signature mismatch, etc) are logged but don't fail the inbox write.
 *
 * The envelope shape mirrors approval-response: orchestrator → session POST,
 * signed with the session's `webhookKey` so the session-webhook MCP server
 * accepts it.
 */
export async function forwardToOrchestratorChat(
  sessions: Map<string, SessionEntry>,
  event: InboundEvent,
): Promise<void> {
  const target = await findLiveOrchestratorChatSession(sessions)
  if (!target?.webhookUrl || !target.webhookKey) return

  const envelope = {
    id: randomUUID(),
    from: 'orchestrator',
    to: target.sessionId,
    type: 'telegram-inbound' as const,
    timestamp: event.timestamp,
    payload: {
      externalId: event.externalId,
      senderId: event.senderId,
      senderName: event.routing?.sender_name ?? '',
      senderUsername: event.routing?.sender_username ?? '',
      chatId: event.routing?.chat_id ?? '',
      content: event.content,
      ...(event.filePath ? { filePath: event.filePath } : {}),
      ...(event.fileName ? { fileName: event.fileName } : {}),
    },
  }

  const body = JSON.stringify(envelope)
  const sig = signBody(target.webhookKey, body)

  try {
    const res = await fetch(target.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-id': 'orchestrator',
        'x-chat-id': 'orchestrator-chat',
        'x-sender-sig': sig,
      },
      body,
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) {
      console.error(
        `[orchestrator] orchestrator-chat forward → ${target.webhookUrl} HTTP ${res.status}`,
      )
    }
  } catch (err) {
    console.error(`[orchestrator] orchestrator-chat forward failed: ${err}`)
  }
}

/**
 * API-54 — Forward a Stop / TaskCompleted / NeedsHumanInput event to the
 * orchestrator-chat session. orchestrator-chat aggregates these (heuristic
 * lives in its prompt.md) and decides whether to surface to the human via
 * Telegram or silence.
 *
 * Envelope shape (NEW type, schema additionin claude-channels): `session-stop`
 * with payload describing what happened in the source session.
 *
 * Best-effort. Errors logged, never thrown.
 */
export async function forwardSessionStopToOrchestratorChat(
  sessions: Map<string, SessionEntry>,
  payload: CallHomePayload,
  eventType: 'Stop' | 'TaskCompleted' | 'NeedsHumanInput',
): Promise<void> {
  const target = await findLiveOrchestratorChatSession(sessions)
  if (!target?.webhookUrl || !target.webhookKey) return

  // Don't forward orchestrator-chat's OWN Stop events back to itself.
  // API-64: also skip if the source session has role='orchestrator-chat' —
  // after a respawn the registry may have a stale entry with a different
  // sessionId than the live orchestrator-chat, causing self-echo loops.
  if (payload.sessionId === target.sessionId) return
  const sourceSession = sessions.get(payload.sessionId)
  if (sourceSession?.role === 'orchestrator-chat') return

  const envelope = {
    id: randomUUID(),
    from: 'orchestrator',
    to: target.sessionId,
    type: 'session-stop' as const,
    timestamp: payload.timestamp || new Date().toISOString(),
    payload: {
      eventType,
      sessionId: payload.sessionId,
      name: payload.name || sourceSession?.name || 'unknown',
      cwd: payload.cwd || sourceSession?.cwd || '',
      summary: payload.summary || '',
      question: payload.question || '',
      options: payload.options || [],
    },
  }

  const body = JSON.stringify(envelope)
  const sig = signBody(target.webhookKey, body)

  try {
    const res = await fetch(target.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sender-id': 'orchestrator',
        'x-chat-id': 'orchestrator-chat',
        'x-sender-sig': sig,
      },
      body,
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) {
      console.error(
        `[orchestrator] session-stop forward → ${target.webhookUrl} HTTP ${res.status}`,
      )
    }
    // API-55 — also append to recent-stops.jsonl ring buffer (last 100)
    appendRecentStop(envelope.payload)
  } catch (err) {
    console.error(`[orchestrator] session-stop forward failed: ${err}`)
  }
}

const RECENT_STOPS_PATH = join(REGISTRY_DIR, 'recent-stops.jsonl')
const RECENT_STOPS_MAX = 100

function appendRecentStop(payload: Record<string, unknown>): void {
  try {
    mkdirSync(REGISTRY_DIR, { recursive: true })
    const line = JSON.stringify({ ts: new Date().toISOString(), ...payload }) + '\n'
    appendFileSync(RECENT_STOPS_PATH, line, { flag: 'a', mode: 0o644 })

    // Cap to last RECENT_STOPS_MAX lines (best-effort, swallow errors)
    try {
      const all = readFileSync(RECENT_STOPS_PATH, 'utf-8').split('\n').filter(Boolean)
      if (all.length > RECENT_STOPS_MAX) {
        writeFileSync(RECENT_STOPS_PATH, all.slice(-RECENT_STOPS_MAX).join('\n') + '\n')
      }
    } catch {
      /* swallow */
    }
  } catch {
    /* logging never breaks the flow */
  }
}

// ─── Orchestrator-chat auto-spawn (API-47) ──────────────────────────────────

const ORCHESTRATOR_CHAT_TMUX_SESSION = 'orchestrator-chat'
const ORCHESTRATOR_CHAT_DIR = join(REGISTRY_DIR, 'orchestrator-chat')
const ORCHESTRATOR_CHAT_PROMPT_FILE = join(ORCHESTRATOR_CHAT_DIR, 'prompt.md')
const ORCHESTRATOR_CHAT_TEMPLATE = join(
  // Walk up from src/ to the package root, then into templates/
  dirname(dirname(REGISTRY_PATH)), // arbitrary; replaced below
  '',
)

function tmuxHasSession(name: string): boolean {
  // Use the `=name` literal-match prefix — without it, tmux does prefix
  // matching (e.g. `orchestrator-chat` would match a `orchestrator-chat-rep`
  // session) and we get false-positives that block re-spawn.
  try {
    const { execSync } = require('child_process') as typeof import('child_process')
    execSync(`tmux has-session -t ${JSON.stringify('=' + name)}`, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Auto-spawn the orchestrator-chat tmux session. Idempotent:
 *   - If a tmux session with the same name already exists → no-op (alive)
 *   - Else, create the prompt file from the bundled template (if missing) and
 *     spawn `tmux new-session -d -s orchestrator-chat 'claude --continue ...'`
 *
 * The Claude session inside tmux is responsible for registering itself with
 * the orchestrator daemon (via the existing call-home-session-start.sh hook
 * + setting `role=orchestrator-chat` in its SessionStart payload).
 *
 * Returns the tmux session name on spawn / already-running, or null when
 * spawn is skipped (tmux missing, claude binary missing, ORCHESTRATOR_CHAT_AUTOSTART=0).
 */
export function maybeSpawnOrchestratorChat(opts?: {
  templatePath?: string
  claudeBin?: string
  cwd?: string
}): string | null {
  if (process.env.ORCHESTRATOR_CHAT_AUTOSTART === '0') {
    console.error('[orchestrator] orchestrator-chat autostart disabled (ORCHESTRATOR_CHAT_AUTOSTART=0)')
    return null
  }

  const { execSync } = require('child_process') as typeof import('child_process')

  // Ensure tmux + claude exist
  try {
    execSync('command -v tmux', { stdio: 'ignore' })
  } catch {
    console.error('[orchestrator] orchestrator-chat skipped: tmux not in PATH')
    return null
  }
  const claudeBin = opts?.claudeBin ?? '/usr/local/bin/claude'
  try {
    execSync(`test -x ${JSON.stringify(claudeBin)}`, { stdio: 'ignore' })
  } catch {
    console.error(`[orchestrator] orchestrator-chat skipped: claude binary not at ${claudeBin}`)
    return null
  }

  if (tmuxHasSession(ORCHESTRATOR_CHAT_TMUX_SESSION)) {
    console.error(
      `[orchestrator] orchestrator-chat tmux session "${ORCHESTRATOR_CHAT_TMUX_SESSION}" already running — skipping spawn`,
    )
    return ORCHESTRATOR_CHAT_TMUX_SESSION
  }

  // Create per-orchestrator dir + copy prompt template if missing
  mkdirSync(ORCHESTRATOR_CHAT_DIR, { recursive: true })
  if (!existsSync(ORCHESTRATOR_CHAT_PROMPT_FILE)) {
    const templatePath =
      opts?.templatePath ??
      join(
        // resilient-channel/src/orchestrator-core.ts → resilient-channel/templates/orchestrator-chat-prompt.md
        dirname(new URL(import.meta.url).pathname),
        '..',
        'templates',
        'orchestrator-chat-prompt.md',
      )
    try {
      const tpl = readFileSync(templatePath, 'utf-8')
      writeFileSync(ORCHESTRATOR_CHAT_PROMPT_FILE, tpl)
      console.error(
        `[orchestrator] orchestrator-chat prompt initialized at ${ORCHESTRATOR_CHAT_PROMPT_FILE}`,
      )
    } catch (err) {
      console.error(
        `[orchestrator] orchestrator-chat prompt template not found at ${templatePath} — skip spawn (${err})`,
      )
      return null
    }
  }

  // Spawn detached tmux session.
  // Use --dangerously-load-development-channels server:session-webhook so the
  // session boots its session-webhook MCP server and registers via the
  // existing call-home-session-start.sh hook with role=orchestrator-chat
  // (set via env CLAUDE_SESSION_ROLE which the hook propagates into the
  // SessionStart payload).
  //
  // Working directory MUST be a Claude-trusted folder (super-repo by default).
  // Otherwise Claude prompts "Yes, I trust this folder" and the session sits
  // blocked forever. After spawn, we send Enter twice (asynchronously) to
  // dismiss:
  //   1. The dev-channels confirmation prompt
  //   2. (in untrusted dirs) the trust-folder prompt
  // Sending Enter when no prompt is on screen is harmless.
  const cwd = opts?.cwd ?? '/Users/marcelo/Developer/ds/super-repo'
  // Use `tmux -e KEY=VAL new-session` so CLAUDE_SESSION_ROLE actually lands in
  // the spawned claude's environment (env-prefix-on-cmd is interpreted by the
  // shell tmux exec'd; doesn't propagate to the child binary on macOS).
  //
  // API-63: pass the orchestrator-chat prompt template into the spawned
  // claude via --append-system-prompt-file. The file was just written to
  // ORCHESTRATOR_CHAT_PROMPT_FILE above (or already exists from a prior
  // boot). Without this flag, the spawned session received forwards but
  // had no instructions on how to react — claudinho stayed silent instead
  // of replying via claude-channels telegram send.
  const cmd =
    `${JSON.stringify(claudeBin)} ` +
    `--dangerously-skip-permissions --dangerously-load-development-channels server:session-webhook ` +
    `--append-system-prompt-file ${JSON.stringify(ORCHESTRATOR_CHAT_PROMPT_FILE)}`

  try {
    // Critical: UNSET TELEGRAM_BOT_TOKEN (and Slack equivalents) on the
    // spawned session. The daemon's wrapper sources ~/.claude/channels/
    // orchestrator/.env which exports these tokens for the daemon's own
    // outbound transports — but if they leak into the orchestrator-chat
    // claude session, the user's `claude-plugins-official/telegram` plugin
    // (auto-loaded by claude on every session) reads `process.env.TELEGRAM_BOT_TOKEN`
    // and starts a SECOND poller against the SAME bot, racing the daemon
    // for getUpdates and producing 409 Conflict errors. tmux's `-e KEY=`
    // (with empty value) is the documented way to clear a var on the
    // spawned session.
    const out = execSync(
      `tmux new-session -d ` +
        `-e CLAUDE_SESSION_ROLE=orchestrator-chat ` +
        `-e TELEGRAM_BOT_TOKEN= ` +
        `-e TELEGRAM_DEFAULT_CHAT_ID= ` +
        `-e SLACK_BOT_TOKEN= ` +
        `-e SLACK_APP_TOKEN= ` +
        `-e SLACK_DEFAULT_CHANNEL= ` +
        `-s ${JSON.stringify(ORCHESTRATOR_CHAT_TMUX_SESSION)} ` +
        `-c ${JSON.stringify(cwd)} ${JSON.stringify(cmd)} 2>&1`,
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (out && out.length > 0) {
      console.error(`[orchestrator] tmux spawn output: ${out.toString().trim()}`)
    }

    // Auto-dismiss any startup prompts. Two prompts can appear at boot:
    //   1. The dev-channels WARNING dialog (always — we pass
    //      --dangerously-load-development-channels). It has TWO options
    //      (1. "I am using this for local development", 2. "Exit") with
    //      option 1 highlighted by default — bare Enter selects it.
    //      (API-63: previously sent "1 Enter", but Claude rendered "1"
    //      as text into the prompt box instead of selecting the option.)
    //   2. The trust-folder dialog (only when cwd is not yet trusted).
    //      It has ONE default-confirm option, so bare Enter dismisses it.
    //
    // Strategy: poll `tmux capture-pane` for ~10s, look for prompt text,
    // dispatch the correct keystrokes. Targeting uses :0.0 (window:pane)
    // for reliability — bare session-name targeting can land in a detached
    // pane on some tmux versions.
    //
    // Both `seenDevChannels` and `seenTrustFolder` latch once handled so
    // we don't spam the dialog with extra Enter keystrokes after it's gone.
    const target = `${JSON.stringify(ORCHESTRATOR_CHAT_TMUX_SESSION + ':0.0')}`
    let seenDevChannels = false
    let seenTrustFolder = false
    let pollAttempts = 0
    const maxPollAttempts = 20 // ~10s at 500ms cadence
    const pollPromptInterval = setInterval(() => {
      pollAttempts++
      if (pollAttempts > maxPollAttempts || (seenDevChannels && seenTrustFolder)) {
        clearInterval(pollPromptInterval)
        return
      }
      let pane = ''
      try {
        pane = execSync(`tmux capture-pane -p -t ${target}`, {
          stdio: ['ignore', 'pipe', 'ignore'],
        }).toString()
      } catch {
        return
      }
      if (!seenDevChannels && /load(ing)? development channel/i.test(pane)) {
        try {
          // Dev-channels dialog highlights option 1 by default — bare Enter
          // confirms it. Sending "1 Enter" would type "1" into the prompt
          // box (Claude treats single-char keystrokes as text input when no
          // dialog is in modal mode). Verified live 2026-04-26: bare Enter
          // dismisses, "1 Enter" does not. (API-63)
          execSync(`tmux send-keys -t ${target} Enter`, { stdio: 'ignore' })
          seenDevChannels = true
          console.error('[orchestrator] orchestrator-chat: dismissed dev-channels prompt (sent "Enter")')
        } catch {
          /* best-effort */
        }
      } else if (!seenTrustFolder && /trust the files in this folder/i.test(pane)) {
        try {
          // Trust-folder dialog has a single default-confirm option.
          execSync(`tmux send-keys -t ${target} Enter`, { stdio: 'ignore' })
          seenTrustFolder = true
          console.error('[orchestrator] orchestrator-chat: dismissed trust-folder prompt (sent "Enter")')
        } catch {
          /* best-effort */
        }
      }
    }, 500)

    console.error(
      `[orchestrator] orchestrator-chat spawned in tmux session "${ORCHESTRATOR_CHAT_TMUX_SESSION}" — attach via: tmux attach -t ${ORCHESTRATOR_CHAT_TMUX_SESSION}`,
    )
    return ORCHESTRATOR_CHAT_TMUX_SESSION
  } catch (err) {
    console.error(`[orchestrator] orchestrator-chat tmux spawn failed: ${err}`)
    return null
  }
}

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
  sessions?: Map<string, SessionEntry>,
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

    // API-47 — forward to the auto-spawned orchestrator-chat session if one
    // has registered. Fire-and-forget; relay errors logged but never block
    // the inbox write or audit emit.
    if (sessions) {
      void forwardToOrchestratorChat(sessions, event)
    }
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
  // API-47 — pass `sessions` so each inbound message also triggers a forward
  // to the orchestrator-chat session (if one has registered with role).
  const telegramInboxPath = wireTelegramInbox(dispatchers.outboundTelegram, undefined, sessions)
  if (dispatchers.outboundTelegram && telegramInboxPath) {
    void dispatchers.outboundTelegram.start().catch((err) => {
      console.error(`[orchestrator] Telegram polling start failed: ${err}`)
    })
    console.error(`[orchestrator] Telegram inbox: ${telegramInboxPath}`)

    // API-47 — auto-spawn the orchestrator-chat tmux session if not already
    // running. Fire-and-forget; spawn failures (tmux missing, claude missing)
    // are logged but don't block daemon boot.
    maybeSpawnOrchestratorChat()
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
