#!/usr/bin/env bun
/**
 * Resilient Channel Server — Orchestrator Entry Point
 *
 * Combines:
 * 1. Webhook transport (port 8799) — receives call-home POSTs from session hooks
 * 2. ResilientChannel — MCP bridge to Claude Code session (buffering, replay, dedup)
 * 3. Session Registry — tracks active sessions, persists to disk
 *
 * Call-home events arrive as JSON POSTs. The webhook transport wraps them as
 * InboundEvent (content = raw JSON string). Before forwarding to Claude, this
 * server parses the JSON, updates the registry, and reformats the content
 * as a human-readable string.
 *
 * Launch:
 *   claude --dangerously-load-development-channels server:resilient-orchestrator
 *
 * Or via MCP config in .mcp.json:
 *   "resilient-orchestrator": {
 *     "command": "bun",
 *     "args": ["packages/entities/initiatives/resilient-channel/src/server-orchestrator.ts"]
 *   }
 */

import { ResilientChannel } from './resilient-channel.js'
import { WebhookTransport } from './webhook-transport.js'
import { loadKey, sign as signBody, verify } from './auth/hmac.js'
import type { InboundEvent } from './types.js'
import { TelegramTransport } from './telegram-transport.js'
import { SlackTransport } from './slack-transport.js'
import {
  PendingApprovals,
  type AuditLine,
  type OnResolvePayload,
} from '../../../../cli/claude-channels/src/services/pending-approvals.js'
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'

// --- Registry (self-contained, no cross-package import) ---

type TerminationReason =
  | 'user-exit'
  | 'supervisor-kill'
  | 'os-signal'
  | 'oom'
  | 'unknown'

interface SessionEntry {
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
  /** Set when the session terminates (Story 1.3). */
  terminationReason?: TerminationReason
  /**
   * Story 2.1 — per-session HMAC key (hex). Captured from the SessionStart
   * call-home payload. Optional: pre-rollout entries have no key and Story
   * 3.1's relay logic will treat absence as "do not sign relay POSTs".
   */
  webhookKey?: string
}

interface TerminatedEntry {
  sessionId: string
  name: string
  reason: TerminationReason
  exitCode: number | null
  signal: string | null
  killedBy: string | null
  terminatedAt: string
}

interface RegistryState {
  sessions: Record<string, SessionEntry>
  /** Story 1.3 — bounded ring buffer for "what terminated recently?" surfacing. */
  recentlyTerminated?: TerminatedEntry[]
  updatedAt: string
}

const RECENTLY_TERMINATED_CAP = 50

const REGISTRY_DIR = join(homedir(), '.claude', 'channels', 'orchestrator')
const REGISTRY_PATH = join(REGISTRY_DIR, 'registry.json')
const ORCHESTRATOR_KEY_PATH = join(REGISTRY_DIR, 'key')
const EVENTS_LOG_PATH = join(REGISTRY_DIR, 'events.jsonl')

/**
 * Story 3.1 — atomic single-line append to `~/.claude/channels/orchestrator/events.jsonl`.
 * One JSON event per line. Errors swallowed — audit must never break the flow.
 */
function appendEventsLog(line: Record<string, unknown>, logPath: string = EVENTS_LOG_PATH): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, JSON.stringify(line) + '\n', { flag: 'a', mode: 0o644 })
  } catch {
    // Audit must never break a relay flow.
  }
}

/**
 * Module-level ring buffer for `recentlyTerminated[]` (Story 1.3). Persisted
 * as part of `RegistryState`. Cap 50 — drop oldest via Array.prototype.shift.
 */
const recentlyTerminated: TerminatedEntry[] = []

function loadRegistry(): Map<string, SessionEntry> {
  try {
    const raw = readFileSync(REGISTRY_PATH, 'utf-8')
    const state = JSON.parse(raw) as RegistryState
    const map = new Map(Object.entries(state.sessions))
    // Forward-compat: pre-heartbeat registry.json files have no lastHeartbeatAt
    for (const entry of map.values()) {
      if ((entry as Partial<SessionEntry>).lastHeartbeatAt === undefined) {
        entry.lastHeartbeatAt = null
      }
    }
    // Story 1.3 forward-compat: rehydrate the ring buffer if present.
    if (Array.isArray(state.recentlyTerminated)) {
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

function saveRegistry(sessions: Map<string, SessionEntry>): void {
  mkdirSync(REGISTRY_DIR, { recursive: true })
  const state: RegistryState = {
    sessions: Object.fromEntries(sessions),
    recentlyTerminated: recentlyTerminated.slice(),
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(REGISTRY_PATH, JSON.stringify(state, null, 2))
}

/** Push to the ring buffer with cap-50 drop-oldest semantics. */
function recordTerminated(entry: TerminatedEntry): void {
  recentlyTerminated.push(entry)
  while (recentlyTerminated.length > RECENTLY_TERMINATED_CAP) {
    recentlyTerminated.shift()
  }
}

/**
 * Append one line to the per-session restarts.log.
 *
 * Inlined here to keep the resilient-channel package free of a cross-package
 * dependency on claude-channels. Mirrors the line format produced by
 * `packages/cli/claude-channels/src/services/restarts-log.ts:append`.
 *
 * Format: `[YYYY-MM-DDTHH:MM:SSZ] <KIND>: key=value key=value\n`
 *
 * Kinds:
 *   - STARTED    (Story 1.1) — session registered via SessionStart [API-44 fix]
 *   - CRASH      (API-44) — Crash envelope received
 *   - TERMINATED (Story 1.3) — SessionTerminated received
 *
 * Errors are swallowed silently — logging must NEVER break the recovery flow.
 */
function appendRestartsLog(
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
    // Logging must never break a recovery flow — swallow errors silently.
  }
}

// --- Crash history (API-44 — Bug 1 fix) -------------------------------------
//
// Mirrors `packages/cli/claude-channels/src/supervisor/crash-history.ts` —
// the SAME on-disk shape so `claude-channels crash-history <id>` reads the
// orchestrator's writes correctly. Inlined here (no cross-package import)
// to keep the resilient-channel runtime self-contained.
//
// When ≥3 crashes land within CRASH_LOOP_WINDOW_MS for a session, emit ONE
// alert (events.jsonl audit + stderr line) then enforce
// CRASH_LOOP_COOLDOWN_MS before another alert is allowed.

type CrashClassification = 'expected' | 'unexpected' | 'oom' | 'killed-by-supervisor'

interface CrashRecord {
  ts: number              // epoch ms — must be number to match the CLI's relativeAge() math
  errStr: string
  exitCode: number
  signal: string | null
  classification: CrashClassification
}

interface SessionCrashState {
  crashes: CrashRecord[]
  lastAlertAt: number | null  // epoch ms (canonical shape)
}

interface CrashHistoryFile {
  sessions: Record<string, SessionCrashState>
  updatedAt?: string
}

const CRASH_HISTORY_PATH = join(REGISTRY_DIR, 'crash-history.json')
const CRASH_HISTORY_MAX = 20
const CRASH_LOOP_WINDOW_MS = 15 * 60 * 1000
const CRASH_LOOP_THRESHOLD = 3
const CRASH_LOOP_COOLDOWN_MS = 30 * 60 * 1000

function loadCrashHistory(): CrashHistoryFile {
  try {
    const raw = readFileSync(CRASH_HISTORY_PATH, 'utf-8')
    const parsed = JSON.parse(raw) as CrashHistoryFile
    return { sessions: parsed.sessions ?? {}, updatedAt: parsed.updatedAt }
  } catch {
    return { sessions: {} }
  }
}

function saveCrashHistory(file: CrashHistoryFile): void {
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

function countRecentCrashes(state: SessionCrashState, nowMs: number): number {
  const windowStart = nowMs - CRASH_LOOP_WINDOW_MS
  return state.crashes.filter((c) => c.ts >= windowStart).length
}

function shouldFireAlert(state: SessionCrashState, nowMs: number): boolean {
  if (countRecentCrashes(state, nowMs) < CRASH_LOOP_THRESHOLD) return false
  if (state.lastAlertAt !== null) {
    const cooldownEnd = state.lastAlertAt + CRASH_LOOP_COOLDOWN_MS
    if (nowMs < cooldownEnd) return false
  }
  return true
}

/**
 * Record a crash + return whether a crash-loop alert should fire NOW.
 * Side-effect transactional: alert decision + lastAlertAt update are baked
 * into the same disk write.
 */
function recordCrashAndCheckAlert(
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

const STALE_THRESHOLD_MS = 30 * 60 * 1000 // 30 min

/**
 * Prune sessions whose lastUpdateAt is older than max(30min, 3 * heartbeatIntervalMs).
 * Default heartbeatIntervalMs = 60s → effective threshold = 30min (unchanged).
 */
function pruneStale(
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

const sessions = loadRegistry()
const pruned = pruneStale(sessions)
if (pruned.length > 0) {
  console.error(`[orchestrator] Pruned ${pruned.length} stale sessions: ${pruned.join(', ')}`)
}

// --- Call-home event processing ---

interface CallHomePayload {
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
  // Heartbeat-only fields (Story 1.2)
  uptime_s?: number
  current_tool?: string
  last_tool_started_at?: string
  pid?: number
  // SessionTerminated-only fields (Story 1.3)
  reason?: string
  exitCode?: number | null
  signal?: string | null
  killedBy?: string | null
  // SessionStart-only field (Story 2.1)
  webhookKey?: string
  // Crash-only field (API-44)
  errStr?: string
}

/**
 * Process a call-home payload. Returns:
 *   - string  → human-readable content for the orchestrator's MCP context
 *   - null    → SUPPRESS the MCP fan-out entirely (heartbeats; NFR3)
 */
function processCallHome(payload: CallHomePayload): string | null {
  const now = payload.timestamp || new Date().toISOString()

  switch (payload.event) {
    case 'SessionStart': {
      const existing = sessions.get(payload.sessionId)
      if (existing && (payload.port || 0) > 0 && existing.port === 0) {
        // Re-registration with real port — update the existing entry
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
      // [API-44 fix — Bug 2] Write STARTED line to per-session restarts.log.
      // Previously dead path: Story 1.1 only wired STARTED into claude-channels'
      // session-registry.ts, but the orchestrator inlines its own register and
      // never called into that helper.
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
        // Update name if provided and better than current
        if (payload.name && payload.name !== 'unknown' && payload.name !== '') {
          existing.name = payload.name
        }
        saveRegistry(sessions)
        return `[SESSION IDLE] ${existing.name} (${payload.sessionId.slice(0, 8)}) — ${payload.summary || 'no summary'}`
      }
      // Late registration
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
      // Silent path — NFR3. Update lastHeartbeatAt only; never emit MCP.
      const existing = sessions.get(payload.sessionId)
      if (existing) {
        existing.lastHeartbeatAt = now
        saveRegistry(sessions)
      }
      // Unknown sessionId: silently dropped (no late-registration; misconfigured hook).
      return null
    }

    case 'SessionEnd': {
      const ending = sessions.get(payload.sessionId)
      const name = ending?.name || payload.name || payload.sessionId.slice(0, 8)
      sessions.delete(payload.sessionId)
      // Story 1.3 backwards-compat: pre-rollout clients that still POST the
      // legacy SessionEnd shape (no reason field) get tracked with reason=unknown.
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
      // [API-44 fix — Bug 1] Route Crash envelopes to inline crash-history
      // persistence + per-session restarts.log + crash-loop alert detection.
      // Silent path (no MCP fan-out) — alerts are surfaced via events.jsonl
      // and logged to stderr; transports can subscribe by tailing the audit.
      // The on-disk shape MUST match `claude-channels/src/supervisor/crash-history.ts`
      // (epoch-ms `ts`, required `classification`) so the CLI reads it correctly.
      const exitCode = payload.exitCode ?? 0
      const signal = payload.signal ?? null
      const errStr = (payload.errStr || '').slice(0, 2000)
      // Classification carried through the payload; default 'unexpected' if absent.
      // Acceptable values: 'expected' | 'unexpected' | 'oom' | 'killed-by-supervisor'.
      const classification: CrashClassification =
        ((payload as CallHomePayload & { classification?: CrashClassification }).classification) || 'unexpected'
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
      // Audit stream — transports / dashboards can tail this for crashes + alerts.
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
        const sessionName = sessions.get(payload.sessionId)?.name || payload.name || payload.sessionId.slice(0, 8)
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
      // Story 1.3 — silent path (NFR3). Update registry + ring buffer +
      // restarts.log; never emit MCP. Returning null short-circuits the
      // request handler before it builds an InboundEvent.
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

// --- Approval envelope handler (Story 3.1) ---

interface ApprovalRequestEnvelope {
  id: string
  from: string
  to: string
  type: 'approval-request'
  timestamp: string
  payload: {
    questionId: string
    sessionId: string
    question: string
    options: Array<{ id: string; label: string }>
    multiSelect: boolean
    timeoutMs?: number
    context?: string
  }
}

interface ApprovalResponseEnvelope {
  id: string
  from: string
  to: string
  type: 'approval-response'
  timestamp: string
  payload: {
    questionId: string
    selected: string[]
    decidedBy: string
    decidedAt: string
    decision?: 'timeout'
  }
}

function isApprovalRequest(env: Record<string, unknown>): boolean {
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

function isApprovalResponse(env: Record<string, unknown>): boolean {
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

async function handleApprovalEnvelope(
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
      // Duplicate questionId — should be unreachable (UUID v4 from hook).
      return { status: 200, message: 'duplicate questionId' }
    }
    // Slack-first / Telegram-second dispatch (architecture line 174).
    if (outboundSlack && SLACK_DEFAULT_CHANNEL) {
      try {
        await ensureSlackStarted()
        await outboundSlack.dispatchApprovalRequest(SLACK_DEFAULT_CHANNEL, {
          questionId: req.questionId,
          question: req.question,
          options: req.options,
          context: req.context,
        })
      } catch (err) {
        console.error(`[orchestrator] Slack dispatch failed: ${err}`)
      }
    }
    if (outboundTelegram && TELEGRAM_DEFAULT_CHAT_ID) {
      try {
        await ensureTelegramStarted()
        await outboundTelegram.dispatchApprovalRequest(TELEGRAM_DEFAULT_CHAT_ID, {
          questionId: req.questionId,
          question: req.question,
          options: req.options,
          multiSelect: req.multiSelect,
          context: req.context,
        })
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

// --- Pending-approvals (Story 3.1) ---

const pendingApprovals = new PendingApprovals()

/** Send the approval-response envelope back to the originating session. */
async function relayApprovalResponse(payload: OnResolvePayload): Promise<void> {
  const session = sessions.get(payload.sessionId)
  // The session may have terminated between request + resolution; the relay is
  // best-effort. Audit captures the attempt regardless via the audit handler.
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

pendingApprovals.onResolve((payload) => {
  // Fire-and-forget — relay errors are non-fatal and logged.
  void relayApprovalResponse(payload)
  appendEventsLog({
    event: 'approval-status',
    questionId: payload.envelope.payload.questionId,
    sessionId: payload.sessionId,
    terminalStatus: payload.trigger === 'timeout' ? 'timeout' : decideTerminalStatus(payload.envelope.payload.selected),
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
    // 'resolved' / 'timeout' lines are emitted by the onResolve handler so they
    // include the actual terminal status; suppress here to avoid duplicates.
    case 'resolved':
    case 'timeout':
      return
  }
})

/**
 * Map a successful resolve's selected[] back to a terminal status. The DoD
 * `jq` query expects `'approved'` / `'denied'`; everything else folds to
 * `'approved'` (the operator picked something other than deny).
 */
function decideTerminalStatus(selected: string[]): 'approved' | 'denied' {
  if (selected.length === 1 && selected[0] === 'deny') return 'denied'
  return 'approved'
}

pendingApprovals.start()

// --- Outbound transports for approval dispatch (Story 3.1) ---

let outboundTelegram: TelegramTransport | null = null
let outboundSlack: SlackTransport | null = null

const TELEGRAM_DEFAULT_CHAT_ID = process.env.TELEGRAM_DEFAULT_CHAT_ID ?? null
const SLACK_DEFAULT_CHANNEL = process.env.SLACK_DEFAULT_CHANNEL ?? null

if (process.env.TELEGRAM_BOT_TOKEN) {
  try {
    outboundTelegram = new TelegramTransport(
      process.env.TELEGRAM_BOT_TOKEN,
      undefined,
      { pendingApprovals },
    )
    // Polling started lazily on first dispatch — avoids competing with another
    // resilient-telegram instance during local dev.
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

let outboundTelegramStarted = false
async function ensureTelegramStarted(): Promise<void> {
  if (!outboundTelegram || outboundTelegramStarted) return
  outboundTelegramStarted = true
  try {
    await outboundTelegram.start()
  } catch (err) {
    console.error(`[orchestrator] Telegram start failed: ${err}`)
    outboundTelegramStarted = false
  }
}

let outboundSlackStarted = false
async function ensureSlackStarted(): Promise<void> {
  if (!outboundSlack || outboundSlackStarted) return
  outboundSlackStarted = true
  try {
    await outboundSlack.start()
  } catch (err) {
    console.error(`[orchestrator] Slack start failed: ${err}`)
    outboundSlackStarted = false
  }
}

// --- Intercepting webhook transport ---
// Override start() instead of constructor — ResilientChannel sets onEvent in its
// constructor, which runs AFTER our constructor. By overriding start(), we build
// the HTTP server when onEvent is already wired to ResilientChannel's handler.

import { randomUUID } from 'crypto'

class OrchestratorWebhookTransport extends WebhookTransport {
  private orchPort: number
  private orchServer: ReturnType<typeof Bun.serve> | null = null
  private orchKey: string | null = null
  private orchKeyPath: string
  private orchWarnedNoKey = false

  constructor(port: number, opts: { keyPath?: string } = {}) {
    super(port)
    this.orchPort = port
    this.orchKeyPath = opts.keyPath ?? ORCHESTRATOR_KEY_PATH
  }

  async start(): Promise<void> {
    // Kill any zombie process holding our port (previous MCP server that outlived its Claude session)
    try {
      const { execSync } = await import('child_process')
      const out = execSync(`lsof -ti :${this.orchPort} 2>/dev/null || true`, { encoding: 'utf-8' }).trim()
      const pids = out.split('\n').filter(Boolean)
      for (const pid of pids) {
        const pidNum = parseInt(pid, 10)
        if (pidNum > 0 && pidNum !== process.pid) {
          process.kill(pidNum, 'SIGTERM')
          console.error(`[orchestrator-webhook] Killed zombie process ${pidNum} on port ${this.orchPort}`)
          await new Promise(r => setTimeout(r, 500))
        }
      }
    } catch (e) {
      console.error(`[orchestrator-webhook] Zombie cleanup failed (non-fatal): ${e}`)
    }

    // Story 2.1 — load HMAC key once at boot. Warn-and-accept exactly once
    // when the key file is absent.
    this.orchKey = loadKey(this.orchKeyPath)
    if (this.orchKey === null && !this.orchWarnedNoKey) {
      console.error(
        `[orchestrator-webhook] WARNING: no key file at ${this.orchKeyPath}; accepting unsigned requests`,
      )
      this.orchWarnedNoKey = true
    }

    // Build our own Bun.serve that intercepts call-home events
    // this.onEvent is set by ResilientChannel at this point
    this.orchServer = Bun.serve({
      port: this.orchPort,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        if (req.method !== 'POST') {
          return new Response('POST only', { status: 405 })
        }

        const body = await req.text()
        if (!body.trim()) {
          return new Response('empty body', { status: 400 })
        }

        // Story 2.1 — wire-level HMAC verification. Skipped silently when
        // key file absent (warn-once already emitted at boot).
        if (this.orchKey !== null) {
          const sig = req.headers.get('x-sender-sig') ?? ''
          if (!sig) {
            return new Response('unsigned request rejected', { status: 401 })
          }
          if (!verify(this.orchKey, body, sig)) {
            return new Response('invalid signature', { status: 401 })
          }
        }

        const url = new URL(req.url)
        const senderId = req.headers.get('x-sender-id') || 'anonymous'
        const chatId = req.headers.get('x-chat-id') || url.searchParams.get('chat_id') || 'default'

        // Try to parse as call-home JSON
        let content = body
        let routing: Record<string, string> = {
          chat_id: chatId,
          path: url.pathname,
          method: req.method,
        }

        // Story 3.1 — approval envelope routing. Intercept BEFORE the call-home
        // shape detection so envelope-typed POSTs land in the approval pipeline.
        try {
          const maybeEnv = JSON.parse(body) as Record<string, unknown>
          if (maybeEnv && (maybeEnv.type === 'approval-request' || maybeEnv.type === 'approval-response')) {
            const result = await handleApprovalEnvelope(maybeEnv)
            return new Response(result.message, { status: result.status })
          }
        } catch {
          // Not JSON — fall through to legacy parser below.
        }

        try {
          const payload = JSON.parse(body) as CallHomePayload
          if (payload.event && payload.sessionId) {
            // It's a call-home event — process through registry and enrich
            const processed = processCallHome(payload)
            // NFR3: a null return signals "suppress MCP fan-out entirely"
            // (heartbeats). Returning empty string is NOT enough — onEvent
            // would still build an InboundEvent and emit notifications/claude/channel.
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
          // Not JSON or not call-home — use raw body as-is
        }

        const event: InboundEvent = {
          externalId: req.headers.get('x-delivery-id') || `wh-${randomUUID().slice(0, 8)}`,
          senderId,
          content,
          routing,
          timestamp: new Date().toISOString(),
        }

        this.onEvent(event)
        return new Response('ok')
      },
    })

    console.error(`[orchestrator-webhook] Listening on http://127.0.0.1:${this.orchPort}`)
  }

  async stop(): Promise<void> {
    this.orchServer?.stop()
    this.orchServer = null
  }
}

// --- Build the orchestrator channel ---

const port = parseInt(process.env.ORCHESTRATOR_PORT || '8799', 10)

// Story 2.1 — RESILIENT_CHANNEL_REQUIRE_AUTH=1 fails closed when no key exists.
// Default behaviour (env unset or 0) preserves the warn-and-accept fallback.
if (process.env.RESILIENT_CHANNEL_REQUIRE_AUTH === '1' && loadKey(ORCHESTRATOR_KEY_PATH) === null) {
  console.error(
    `FATAL: RESILIENT_CHANNEL_REQUIRE_AUTH=1 but no key file at ${ORCHESTRATOR_KEY_PATH} — aborting`,
  )
  process.exit(2)
}

const transport = new OrchestratorWebhookTransport(port)

// Build status summary for instructions
function registryStatusLine(): string {
  const active = Array.from(sessions.values()).filter(s => s.status !== 'ended')
  if (active.length === 0) return 'No active sessions currently registered.'
  return active.map(s => `• ${s.name} (${s.sessionId.slice(0, 8)}) — ${s.status}${s.lastSummary ? ': ' + s.lastSummary.slice(0, 80) : ''}`).join('\n')
}

const channel = new ResilientChannel({
  name: 'resilient-orchestrator',
  transport,
  twoWay: false, // Orchestrator doesn't reply via webhook — it uses Slack/Telegram
  allowlist: new Set(['call-home', 'anonymous']), // Accept call-home hook POSTs + manual curl
  instructions: [
    'You are the Session Orchestrator. You receive call-home events from other Claude Code sessions.',
    '',
    'Events arrive with source="call-home" in routing metadata. Format:',
    '• [SESSION STARTED] <name> (<id>) — a new session registered',
    '• [SESSION IDLE] <name> (<id>) — session finished generating, awaiting instructions',
    '• [SESSION ENDED] <name> — session terminated',
    '',
    'The session registry is persisted at ~/.claude/channels/orchestrator/registry.json.',
    '',
    'When a human asks "what\'s running?", read the registry file and format a status summary.',
    'When a human says "tell <session> to <instruction>", POST the instruction to the session\'s webhookUrl.',
    '',
    `Current registry state:\n${registryStatusLine()}`,
  ].join('\n'),
})

console.error(`[orchestrator] Starting on port ${port}`)
console.error(`[orchestrator] Registry: ${REGISTRY_PATH}`)
console.error(`[orchestrator] Active sessions: ${sessions.size}`)

channel.start().catch((err) => {
  console.error(`Fatal: ${err}`)
  process.exit(1)
})

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
