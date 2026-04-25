#!/usr/bin/env bun
/**
 * Resilient Channel Server — Orchestrator (MCP-mode entrypoint)
 *
 * Combines the orchestrator daemon with an MCP `ResilientChannel` so a
 * Claude Code session can attach as the "operator chat" — receiving
 * registry events as MCP notifications and acting on them.
 *
 * **API-45 refactor:** all daemon logic now lives in `orchestrator-core.ts`
 * and is shared with `server-orchestrator-daemon.ts` (the headless daemon
 * that launchd runs). This file is *only* the MCP wrapper — it builds the
 * channel, wires the webhook fetch handler to also forward events to MCP,
 * and starts everything.
 *
 * **Important architectural note:** if the launchd-managed daemon is already
 * serving port 8799, this entrypoint will `kill` it on startup and take
 * ownership (legacy "kill zombies" behaviour, preserved here for the operator-chat
 * case where the human explicitly wants this session to be the orchestrator).
 * That is the inverse of the daemon's polite "yield to peer" behaviour.
 *
 * **Recommended config:** do NOT put this file in `.mcp.json`. Sessions that
 * read `.mcp.json` will needlessly spawn the orchestrator and stomp on the
 * launchd-managed daemon. For "operator chat", launch a dedicated session
 * with this entrypoint explicitly:
 *
 *   claude --dangerously-load-development-channels server:resilient-orchestrator
 *
 * (or whatever the explicit invocation form is for your setup).
 */

import { ResilientChannel } from './resilient-channel.js'
import { WebhookTransport } from './webhook-transport.js'
import { loadKey } from './auth/hmac.js'
import {
  REGISTRY_PATH,
  ORCHESTRATOR_KEY_PATH,
  bootOrchestratorState,
  createOrchestratorWebhookHandler,
  registryStatusLine,
} from './orchestrator-core.js'

const PORT = parseInt(process.env.ORCHESTRATOR_PORT || '8799', 10)

// Story 2.1 — fail-closed mode.
if (
  process.env.RESILIENT_CHANNEL_REQUIRE_AUTH === '1' &&
  loadKey(ORCHESTRATOR_KEY_PATH) === null
) {
  console.error(
    `FATAL: RESILIENT_CHANNEL_REQUIRE_AUTH=1 but no key file at ${ORCHESTRATOR_KEY_PATH} — aborting`,
  )
  process.exit(2)
}

const { sessions, pendingApprovals, dispatchers } = bootOrchestratorState()

// MCP-mode webhook transport: takes ownership of the port (kill-zombies),
// then delegates routing/handling to the shared core handler. The core
// handler's `onEvent` callback forwards events to ResilientChannel for MCP
// fan-out — that's the *only* MCP-specific concern this transport adds.
class OrchestratorWebhookTransport extends WebhookTransport {
  private orchPort: number
  private orchServer: ReturnType<typeof Bun.serve> | null = null

  constructor(port: number) {
    super(port)
    this.orchPort = port
  }

  async start(): Promise<void> {
    // Legacy "kill zombies" — preserved for MCP-mode (operator-chat) only.
    // The daemon entrypoint deliberately does NOT do this.
    try {
      const { execSync } = await import('child_process')
      const out = execSync(`lsof -ti :${this.orchPort} 2>/dev/null || true`, {
        encoding: 'utf-8',
      }).trim()
      const pids = out.split('\n').filter(Boolean)
      for (const pid of pids) {
        const pidNum = parseInt(pid, 10)
        if (pidNum > 0 && pidNum !== process.pid) {
          process.kill(pidNum, 'SIGTERM')
          console.error(
            `[orchestrator-webhook] Killed zombie process ${pidNum} on port ${this.orchPort}`,
          )
          await new Promise((r) => setTimeout(r, 500))
        }
      }
    } catch (e) {
      console.error(`[orchestrator-webhook] Zombie cleanup failed (non-fatal): ${e}`)
    }

    const handler = createOrchestratorWebhookHandler({
      keyPath: ORCHESTRATOR_KEY_PATH,
      sessions,
      pendingApprovals,
      dispatchers,
      // Forward processed call-home events to the MCP channel for fan-out.
      onEvent: (event) => this.onEvent(event),
    })

    this.orchServer = Bun.serve({
      port: this.orchPort,
      hostname: '127.0.0.1',
      fetch: handler,
    })

    console.error(`[orchestrator-webhook] Listening on http://127.0.0.1:${this.orchPort}`)
  }

  async stop(): Promise<void> {
    this.orchServer?.stop()
    this.orchServer = null
  }
}

// Build the MCP channel.
const transport = new OrchestratorWebhookTransport(PORT)

const channel = new ResilientChannel({
  name: 'resilient-orchestrator',
  transport,
  twoWay: false, // Orchestrator doesn't reply via webhook — uses Slack/Telegram.
  allowlist: new Set(['call-home', 'anonymous']),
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
    `Current registry state:\n${registryStatusLine(sessions)}`,
  ].join('\n'),
})

console.error(`[orchestrator] Starting on port ${PORT}`)
console.error(`[orchestrator] Registry: ${REGISTRY_PATH}`)
console.error(`[orchestrator] Active sessions: ${sessions.size}`)

channel.start().catch((err) => {
  console.error(`Fatal: ${err}`)
  process.exit(1)
})

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
