#!/usr/bin/env bun
/**
 * Resilient Channel Server — Telegram Entry Point
 *
 * Start:
 *   TELEGRAM_BOT_TOKEN=xxx bun run src/server-telegram.ts
 *
 * Or with Claude Code:
 *   TELEGRAM_BOT_TOKEN=xxx claude --dangerously-load-development-channels server:resilient-telegram
 *
 * Self-healing test:
 *   1. Start Claude with channel
 *   2. Send a Telegram message → Claude processes it
 *   3. Kill Claude session
 *   4. Send more Telegram messages → they buffer in state.json
 *   5. Restart Claude → buffered messages replay automatically
 *
 * Allowlist (deny-first):
 *   TELEGRAM_ALLOWED_IDS is REQUIRED — comma-separated Telegram user IDs.
 *   No IDs = no messages get through. Security first.
 *   Find your ID: message @userinfobot on Telegram.
 */

import { ResilientChannel } from './resilient-channel.js'
import { TelegramTransport } from './telegram-transport.js'

const token = process.env.TELEGRAM_BOT_TOKEN
if (!token) {
  console.error('Fatal: TELEGRAM_BOT_TOKEN is required')
  console.error('Get one from @BotFather on Telegram')
  process.exit(1)
}

const allowedRaw = process.env.TELEGRAM_ALLOWED_IDS
if (!allowedRaw) {
  console.error('Fatal: TELEGRAM_ALLOWED_IDS is required (deny-first policy)')
  console.error('Set to comma-separated Telegram user IDs. Find yours via @userinfobot')
  process.exit(1)
}

const transport = new TelegramTransport(token)
const allowlist = new Set(allowedRaw.split(',').map((id) => id.trim()))

const channel = new ResilientChannel({
  name: 'resilient-telegram',
  transport,
  twoWay: true,
  allowlist,
  instructions: [
    'Messages are from Telegram users. The sender_name and sender_username are in the event meta.',
    'Reply naturally using the reply tool with the chat_id from the event.',
    'Keep replies concise — Telegram is a chat context, not a document.',
  ].join(' '),
})

channel.start().catch((err) => {
  console.error(`Fatal: ${err}`)
  process.exit(1)
})

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
