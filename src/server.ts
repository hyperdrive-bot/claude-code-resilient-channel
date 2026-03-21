#!/usr/bin/env bun
/**
 * Resilient Channel Server — Entry Point
 *
 * Starts a self-healing MCP channel with webhook transport.
 * Test with: claude --dangerously-load-development-channels server:resilient-webhook
 *
 * Send events:
 *   curl -X POST localhost:8788 -d "build failed on main"
 *   curl -X POST localhost:8788 -H "x-chat-id: ci" -d "deploy succeeded"
 *
 * Self-healing test:
 *   1. Start Claude with channel
 *   2. Send a webhook → Claude processes it
 *   3. Kill Claude session (Ctrl+C)
 *   4. Send more webhooks → they buffer in state.json
 *   5. Restart Claude with channel → buffered events replay automatically
 */

import { ResilientChannel } from './resilient-channel.js'
import { WebhookTransport } from './webhook-transport.js'

const port = parseInt(process.env.CHANNEL_PORT || '8788', 10)
const name = process.env.CHANNEL_NAME || 'resilient-webhook'

const transport = new WebhookTransport(port)

const channel = new ResilientChannel({
  name,
  transport,
  twoWay: false, // webhook is one-way; set true for chat transports
  instructions: 'Events are HTTP webhook payloads. Act on them in the current workspace.',
})

channel.start().catch((err) => {
  console.error(`Fatal: ${err}`)
  process.exit(1)
})

// Graceful shutdown
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
