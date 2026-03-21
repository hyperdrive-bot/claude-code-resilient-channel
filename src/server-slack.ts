#!/usr/bin/env bun
/**
 * Resilient Channel Server — Slack Entry Point
 *
 * Uses Socket Mode — no public URL needed.
 *
 * Token resolution (checked in order):
 *   1. CLAUDE_CODE_SLACK_BOT_TOKEN / CLAUDE_CODE_SLACK_APP_TOKEN (shared with /slack skill)
 *   2. SLACK_BOT_TOKEN / SLACK_APP_TOKEN (standard names)
 *
 * Allowed IDs resolution:
 *   1. CLAUDE_CODE_SLACK_USER_ID
 *   2. SLACK_ALLOWED_IDS
 *
 * All set in ~/.zshrc — shared across /slack skill and resilient-slack channel.
 *
 * Launch:
 *   claude --dangerously-load-development-channels server:resilient-slack
 */

import { ResilientChannel } from './resilient-channel.js'
import { SlackTransport } from './slack-transport.js'

function resolve(names: string[], label: string): string {
  for (const name of names) {
    const val = process.env[name]
    if (val) {
      console.error(`[slack] ${label} from ${name}`)
      return val
    }
  }
  console.error(`Fatal: ${label} not found. Set one of: ${names.join(', ')}`)
  process.exit(1)
}

const botToken = resolve(['CLAUDE_CODE_SLACK_BOT_TOKEN', 'SLACK_BOT_TOKEN'], 'Bot token')
const appToken = resolve(['CLAUDE_CODE_SLACK_APP_TOKEN', 'SLACK_APP_TOKEN'], 'App token')
const allowedRaw = resolve(['CLAUDE_CODE_SLACK_USER_ID', 'SLACK_ALLOWED_IDS'], 'Allowed IDs')

const transport = new SlackTransport(botToken, appToken)
const allowlist = new Set(allowedRaw.split(',').map((id) => id.trim()))

const channel = new ResilientChannel({
  name: 'resilient-slack',
  transport,
  twoWay: true,
  allowlist,
  instructions: [
    'Messages arrive from Slack. Check the "source" meta attribute:',
    '',
    'source="dm" → Direct message. Reply using the reply tool with the reply_to value as destination.',
    '',
    'source="mention" → Someone @mentioned you in a channel. The bot already reacted with :eyes: to acknowledge.',
    'DO NOT reply in the channel. Instead, reply via DM using the reply_to value (which is their DM channel).',
    'Start your DM reply with context: "Re: your message in <mention_thread_link> —" then elaborate.',
    'This keeps channels clean and gives the user a detailed private response.',
    '',
    'source="channel" → Message in a channel (not a mention). Same as mention — reply via DM.',
    '',
    'Keep replies concise. Use Slack mrkdwn: *bold*, `code`, ```code blocks```.',
    '',
    'CRITICAL: Call the reply tool EXACTLY ONCE per inbound message. Compose your COMPLETE response first, then send it in a single reply call. NEVER send multiple reply calls for the same message — each call creates a separate Slack message.',
  ].join('\n'),
})

channel.start().catch((err) => {
  console.error(`Fatal: ${err}`)
  process.exit(1)
})

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
