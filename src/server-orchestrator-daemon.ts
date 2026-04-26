#!/usr/bin/env bun
/**
 * Resilient Channel — Daemon-Only Orchestrator (API-45)
 *
 * Single-instance daemon that owns:
 *   - Webhook receiver on port 8799 (configurable via ORCHESTRATOR_PORT)
 *   - Session registry persistence
 *   - Crash-history persistence + alert dispatch
 *   - Per-session restarts.log audit
 *   - Approval-request relay (via Telegram/Slack transports if env vars set)
 *
 * Designed to be run by launchd (or any process supervisor) as the **only**
 * orchestrator on this machine. Unlike `server-orchestrator.ts` (the MCP
 * mode), this entrypoint:
 *
 *   - has NO MCP stdio dependency — runs headless
 *   - does NOT include the legacy "kill zombies" code that breaks
 *     multi-instance setups (the daemon is the only legitimate owner of the
 *     port; a port collision means another orchestrator is already running
 *     and we should yield, not stomp)
 *   - does NOT spawn from `.mcp.json` — sessions don't accidentally become
 *     daemon by reading a config file
 *
 * Launch via launchd (recommended):
 *   ~/Library/LaunchAgents/com.hyperdrive.resilient-orchestrator.plist
 *
 * Or manually:
 *   bun src/server-orchestrator-daemon.ts
 */

import {
  REGISTRY_PATH,
  ORCHESTRATOR_KEY_PATH,
  bootOrchestratorState,
  createOrchestratorWebhookHandler,
} from './orchestrator-core.js'
import { loadKey } from './auth/hmac.js'

const PORT = parseInt(process.env.ORCHESTRATOR_PORT || '8799', 10)

// Story 2.1 fail-closed mode — refuse to start without a key file when
// RESILIENT_CHANNEL_REQUIRE_AUTH=1 is set. Default behaviour is warn-and-accept.
if (
  process.env.RESILIENT_CHANNEL_REQUIRE_AUTH === '1' &&
  loadKey(ORCHESTRATOR_KEY_PATH) === null
) {
  console.error(
    `FATAL: RESILIENT_CHANNEL_REQUIRE_AUTH=1 but no key file at ${ORCHESTRATOR_KEY_PATH} — aborting`,
  )
  process.exit(2)
}

// Pre-flight: if another process is already on PORT, exit cleanly. This is
// the deliberate inverse of the MCP entrypoint's "kill zombies" code — the
// daemon is single-instance by design, and a healthy peer should be
// respected, not killed. Likely scenarios:
//   1. Another launchd-managed instance is already running (we shouldn't double-bind)
//   2. The MCP-mode orchestrator (operator chat session) is running; let it serve
//   3. A stale process is genuinely zombie — operator should clean it up explicitly
//      with `lsof -ti :PORT | xargs kill` rather than rely on auto-killing.
async function probePeer(port: number): Promise<'healthy' | 'unreachable'> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'GET',
      signal: AbortSignal.timeout(1_000),
    })
    // The webhook is POST-only — a healthy peer responds with 405.
    return res.status === 405 || res.status === 200 ? 'healthy' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

const peer = await probePeer(PORT)
if (peer === 'healthy') {
  console.error(
    `[orchestrator-daemon] Healthy peer already serving on port ${PORT} — yielding (exit 0).`,
  )
  process.exit(0)
}

const { sessions, pendingApprovals, dispatchers, telegramInboxPath } = bootOrchestratorState()

const handler = createOrchestratorWebhookHandler({
  keyPath: ORCHESTRATOR_KEY_PATH,
  sessions,
  pendingApprovals,
  dispatchers,
  // No onEvent — daemon mode does NOT forward to MCP.
})

console.error(`[orchestrator-daemon] Starting on port ${PORT}`)
console.error(`[orchestrator-daemon] Registry: ${REGISTRY_PATH}`)
console.error(`[orchestrator-daemon] Active sessions: ${sessions.size}`)
console.error(
  `[orchestrator-daemon] Telegram dispatch: ${dispatchers.outboundTelegram ? 'enabled (polling started, inbox: ' + telegramInboxPath + ')' : 'disabled (TELEGRAM_BOT_TOKEN unset)'}`,
)
console.error(
  `[orchestrator-daemon] Slack dispatch: ${dispatchers.outboundSlack ? 'enabled' : 'disabled (SLACK_BOT_TOKEN/SLACK_APP_TOKEN unset)'}`,
)

const server = Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  fetch: handler,
})

console.error(`[orchestrator-daemon] Listening on http://127.0.0.1:${server.port}`)

function shutdown(signal: string): void {
  console.error(`[orchestrator-daemon] ${signal} received — shutting down`)
  try {
    server.stop()
  } catch {
    /* ignore */
  }
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
