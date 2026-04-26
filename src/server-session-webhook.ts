#!/usr/bin/env bun
/**
 * Per-Session Webhook Channel — Lightweight inbound channel for every Claude Code session.
 *
 * Listens on a random available port, writes the port to a discovery file,
 * and forwards incoming POSTs as MCP channel notifications to the session.
 *
 * The call-home hooks read the port from the discovery file and include it
 * in the SessionStart payload so the orchestrator knows how to reach this session.
 *
 * Discovery file: ~/.claude/channels/session-webhook/state.json (port field)
 *
 * Usage via .mcp.json:
 *   "session-webhook": {
 *     "command": "bun",
 *     "args": ["path/to/server-session-webhook.ts"]
 *   }
 *
 * Then: claude --dangerously-load-development-channels server:session-webhook
 */

import { ResilientChannel } from './resilient-channel.js'
import { WebhookTransport } from './webhook-transport.js'
import { writeFileSync, mkdirSync, renameSync, unlinkSync } from 'fs'
import { join } from 'path'
import { randomBytes, randomUUID } from 'crypto'

// Find an available port — use 0 to let the OS assign one
const requestedPort = parseInt(process.env.SESSION_WEBHOOK_PORT || '0', 10)

// We can't use port 0 with WebhookTransport directly since it hardcodes the port.
// Instead, create a minimal Bun server to find a free port, then use that.
const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('probe') })
const assignedPort = probe.port
probe.stop()

// Story 2.1 — generate a per-session HMAC key, write it atomically (mode 0600)
// inside the same `stateDir` we already use for resilient-channel state.
const sessionDir = `${process.env.HOME}/.claude/channels/session-webhook-${assignedPort}`
mkdirSync(sessionDir, { recursive: true })
const sessionKey = randomBytes(32).toString('hex')
const keyPath = join(sessionDir, 'key')
const keyTmpPath = join(sessionDir, `.tmp-key-${randomUUID()}`)
writeFileSync(keyTmpPath, sessionKey, { mode: 0o600 })
renameSync(keyTmpPath, keyPath)
console.error(`[session-webhook] Wrote per-session key (32 bytes) to ${keyPath}`)

const transport = new WebhookTransport(assignedPort, { keyPath })

const channel = new ResilientChannel({
  name: 'session-webhook',
  transport,
  twoWay: false,
  instructions: [
    'You may receive messages from the Session Orchestrator via this webhook channel.',
    'These are instructions or queries from a human relayed through the orchestrator.',
    'Treat them as if the human typed them directly.',
    'When you finish the requested work, your Stop hook will automatically notify the orchestrator.',
  ].join('\n'),
  stateDir: sessionDir,
})

// Write a port discovery file that the call-home hook can read
const discoveryDir = join(process.env.HOME || '~', '.claude', 'channels', 'session-ports')
mkdirSync(discoveryDir, { recursive: true })
const ppid = process.ppid // Claude Code process is our parent
writeFileSync(
  join(discoveryDir, `${ppid}.json`),
  JSON.stringify({ port: assignedPort, pid: process.pid, ppid, startedAt: new Date().toISOString() }),
)
console.error(`[session-webhook] Assigned port: ${assignedPort}, discovery: ${discoveryDir}/${ppid}.json`)
console.error(`WEBHOOK_KEY_PATH=${keyPath}`)

// IMPORTANT — await channel.start() at top level so the HTTP port is bound
// AND the discovery file is written BEFORE the script body finishes.
//
// Why: ResilientChannel.start() registers `process.stdin.on('end', handleDisconnect)`
// AFTER `await transport.start()` resolves. If channel.start() is fire-and-forget,
// the script body completes synchronously and the event loop is free to drain.
// When Claude Code spawns this server detached (tmux, etc.) and immediately
// closes stdin, the stdio transport sees EOF and the bun process can exit as a
// zombie BEFORE transport.start() binds the port — leaving an orphan
// session-webhook-* dir with state.json + runs/ but no `key` file or listener.
//
// Top-level await blocks the script body until start() resolves, guaranteeing
// the port is bound + listening when (or before) the parent disconnect fires.
try {
  await channel.start()
} catch (err) {
  console.error(`Fatal: ${err}`)
  process.exit(1)
}

// Cleanup discovery file + key file on exit
const discoveryFile = join(discoveryDir, `${ppid}.json`)
function cleanupAndExit() {
  try { unlinkSync(discoveryFile) } catch {}
  try { unlinkSync(keyPath) } catch {}
  process.exit(0)
}
process.on('SIGINT', cleanupAndExit)
process.on('SIGTERM', cleanupAndExit)
process.on('exit', () => {
  try { unlinkSync(discoveryFile) } catch {}
  try { unlinkSync(keyPath) } catch {}
})
