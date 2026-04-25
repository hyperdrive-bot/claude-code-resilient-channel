/**
 * SlackTransport — Two-way Slack bot transport via Socket Mode
 *
 * Behavior:
 *   - DMs: forwarded directly to Claude, replies go back to DM
 *   - Channel @mentions: bot reacts with :eyes:, forwards to Claude,
 *     Claude replies in DM with full context (channel name, thread link)
 *
 * Required env vars:
 *   SLACK_BOT_TOKEN    — xoxb-... token
 *   SLACK_APP_TOKEN    — xapp-... token (for Socket Mode)
 */

import { App } from '@slack/bolt'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ChannelTransport, InboundEvent } from './types.js'
import type { CallbackPending } from './transports/telegram/callbacks.js'

export class SlackTransport implements ChannelTransport {
  name = 'slack'
  onEvent: (event: InboundEvent) => void = () => {}

  private app: App
  private botToken: string
  private dmChannelCache = new Map<string, string>()
  private teamDomain: string | null = null
  private activeThreads = new Set<string>()
  private inboxDir: string
  /**
   * Story 3.1 — shared pending-approvals map. Wired by the orchestrator at
   * boot. Optional so non-orchestrator deployments don't pay the price.
   */
  private pendingApprovals: CallbackPending | null = null

  constructor(
    botToken: string,
    appToken: string,
    inboxDir?: string,
    opts: { pendingApprovals?: CallbackPending } = {},
  ) {
    this.botToken = botToken
    this.inboxDir = inboxDir ?? join(
      process.env.HOME || '~',
      '.claude', 'channels', 'resilient-slack', 'inbox',
    )
    mkdirSync(this.inboxDir, { recursive: true })
    this.app = new App({
      token: botToken,
      appToken,
      socketMode: true,
    })
    this.pendingApprovals = opts.pendingApprovals ?? null
  }

  /** Inject (or replace) the pending-approvals map after construction. */
  setPendingApprovals(pending: CallbackPending): void {
    this.pendingApprovals = pending
  }

  async start(): Promise<void> {
    // Resolve team domain for thread links
    try {
      const info = await this.app.client.auth.test()
      const url = info.url as string // e.g. https://devsquadworkspace.slack.com/
      this.teamDomain = url.replace(/^https?:\/\//, '').replace(/\.slack\.com\/?$/, '')
    } catch {
      console.error('[slack] WARN: Could not resolve team domain for links')
    }

    // Debug middleware
    this.app.use(async ({ body, next }) => {
      console.error(`[slack] event type=${body.type} inner=${(body as any).event?.type ?? 'n/a'}`)
      await next()
    })

    // DMs + channel messages (including thread follow-ups)
    this.app.message(async ({ message }) => {
      console.error(`[slack] message: subtype=${message.subtype ?? 'none'} user=${'user' in message ? message.user : 'n/a'} channel=${message.channel} thread_ts=${'thread_ts' in message ? message.thread_ts : 'none'}`)
      if (message.subtype && message.subtype !== 'file_share') return
      if ('bot_id' in message && message.bot_id) return
      let msgText = 'text' in message ? message.text : ''
      const msgFiles = 'files' in message ? (message as any).files : []

      const isDM = message.channel.startsWith('D')
      const threadTs = 'thread_ts' in message ? message.thread_ts : undefined
      const isThreadFollowUp = !isDM && threadTs && this.activeThreads.has(`${message.channel}:${threadTs}`)

      // In channels: only process DMs, active thread follow-ups, or messages containing @mention
      // (app_mention handler catches explicit mentions separately)
      if (!isDM && !isThreadFollowUp) return

      const dmChannel = isDM ? message.channel : await this.getDMChannel(message.user ?? '')
      const threadLink = !isDM ? this.buildThreadLink(message.channel, threadTs ?? message.ts) : ''

      // Download first file attachment if present
      let filePath: string | undefined
      let fileName: string | undefined
      if (msgFiles && msgFiles.length > 0) {
        const file = msgFiles[0]
        fileName = file.name || `file-${Date.now()}`
        try {
          filePath = await this.downloadSlackFile(file.url_private, fileName)
          console.error(`[slack] Downloaded ${fileName} → ${filePath}`)

          // Auto-transcribe audio files
          const isAudio = /\.(mp3|m4a|wav|ogg|webm|mp4|flac)$/i.test(fileName)
          if (isAudio && process.env.OPENAI_API_KEY) {
            try {
              const transcript = await this.transcribeAudio(filePath)
              msgText = `[Voice transcription]: ${transcript}`
              console.error(`[slack] Transcribed ${fileName} (${transcript.length} chars)`)
            } catch (err) {
              console.error(`[slack] WARN: Transcription failed: ${err}`)
            }
          }
        } catch (err) {
          console.error(`[slack] WARN: Failed to download ${fileName}: ${err}`)
        }
      }

      // Skip if no text and no file
      if (!msgText && !filePath) return

      const replyTo = `${message.channel}:${message.ts}`
      console.error(`[slack] INBOUND isDM=${isDM} dmChannel=${dmChannel} reply_to=${replyTo}`)

      const event: InboundEvent = {
        externalId: message.ts,
        senderId: message.user ?? 'unknown',
        content: msgText || `(${fileName || 'attachment'})`,
        filePath,
        fileName,
        routing: {
          chat_id: message.channel,
          thread_ts: (threadTs ?? message.ts) ?? message.ts,
          sender_id: message.user ?? 'unknown',
          source: isDM ? 'dm' : 'thread_followup',
          reply_to: replyTo,
          ...(threadLink ? { mention_channel: message.channel, mention_thread_link: threadLink } : {}),
        },
        timestamp: new Date(parseFloat(message.ts) * 1000).toISOString(),
      }

      this.onEvent(event)
    })

    // Channel @mentions — react :eyes:, forward to Claude, route reply to DM
    this.app.event('app_mention', async ({ event, say }) => {
      console.error(`[slack] app_mention: user=${event.user} channel=${event.channel} text=${event.text.slice(0, 50)}`)

      // Track this thread so follow-up replies arrive without @mention
      const threadKey = `${event.channel}:${event.thread_ts ?? event.ts}`
      this.activeThreads.add(threadKey)
      console.error(`[slack] tracking thread ${threadKey}`)

      // Acknowledge in channel with :eyes: emoji
      try {
        await this.app.client.reactions.add({
          channel: event.channel,
          timestamp: event.ts,
          name: 'eyes',
        })
      } catch {
        // May fail if already reacted
      }

      // Resolve DM channel for the user
      const dmChannel = await this.getDMChannel(event.user)

      // Build thread link for context
      const threadLink = this.buildThreadLink(event.channel, event.thread_ts ?? event.ts)

      // Strip the bot mention from the text
      let cleanText = event.text.replace(/<@[A-Z0-9]+>/g, '').trim()

      // If mention is in a thread and text is empty after stripping,
      // fetch the thread to give Claude the full context
      if (!cleanText && event.thread_ts) {
        try {
          const replies = await this.app.client.conversations.replies({
            channel: event.channel,
            ts: event.thread_ts,
            limit: 10,
          })
          const threadMessages = (replies.messages ?? [])
            .filter((m: any) => !m.bot_id && m.text)
            .map((m: any) => m.text)
          cleanText = threadMessages.join('\n---\n')
          console.error(`[slack] fetched ${threadMessages.length} thread messages for context`)
        } catch (err) {
          console.error(`[slack] WARN: Could not fetch thread: ${err}`)
          cleanText = '(mentioned in thread — could not fetch context)'
        }
      }

      const inbound: InboundEvent = {
        externalId: event.ts,
        senderId: event.user,
        content: cleanText,
        routing: {
          chat_id: event.channel,
          thread_ts: event.thread_ts ?? event.ts,
          sender_id: event.user,
          source: 'mention',
          // Reply goes to DM (top-level, no thread — it's a new DM conversation)
          reply_to: dmChannel,
          // Include context so Claude knows where the mention came from
          mention_channel: event.channel,
          mention_thread_link: threadLink,
        },
        timestamp: new Date(parseFloat(event.ts) * 1000).toISOString(),
      }

      this.onEvent(inbound)
    })

    // Story 3.1 — approval button handler. Matches Telegram callback_data
    // encoding (`approval:<questionId>:<optionId>`) so both transports share
    // the same `pendingApprovals` resolution path.
    this.app.action(/^approval:.+/, async ({ ack, action, body }) => {
      await ack()
      if (!this.pendingApprovals) return
      const value = (action as { value?: string }).value
      if (typeof value !== 'string') return
      const rest = value.slice('approval:'.length)
      const colon = rest.indexOf(':')
      if (colon < 0) return
      const questionId = rest.slice(0, colon)
      const optionId = rest.slice(colon + 1)
      const decidedBy = (body as { user?: { id?: string } }).user?.id ?? 'unknown'
      const outcome = this.pendingApprovals.resolve(
        questionId,
        [optionId],
        decidedBy,
      )
      if (outcome === 'unknown') {
        this.pendingApprovals.recordUnknown(questionId)
      } else if (outcome === 'duplicate') {
        this.pendingApprovals.recordDuplicate(questionId)
      }
    })

    await this.app.start()
    console.error('[slack] Socket Mode connected')
  }

  /**
   * Story 3.1 — dispatch an approval-request as a Block Kit message.
   *
   * Single-select only on Slack (architecture decision; Telegram covers
   * multi-select). Each option becomes a `button` action with the same
   * `value` encoding used by Telegram's `callback_data`.
   */
  async dispatchApprovalRequest(
    channelId: string,
    args: {
      questionId: string
      question: string
      options: Array<{ id: string; label: string }>
      context?: string
    },
  ): Promise<void> {
    const text = args.context
      ? `${args.question}\n\n_${args.context}_`
      : args.question
    await this.app.client.chat.postMessage({
      channel: channelId,
      text: args.question,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text },
        },
        {
          type: 'actions',
          elements: args.options.map((opt, i) => ({
            type: 'button',
            text: { type: 'plain_text', text: opt.label },
            value: `approval:${args.questionId}:${opt.id}`,
            action_id: `approval:${args.questionId}:${i}`,
          })),
        },
      ],
    })
  }

  async stop(): Promise<void> {
    await this.app.stop()
    console.error('[slack] Disconnected')
  }

  async send(destination: string, text: string): Promise<void> {
    console.error(`[slack] SEND destination="${destination}" textLen=${text.length}`)
    const colonIdx = destination.indexOf(':')
    if (colonIdx > 0) {
      const channel = destination.slice(0, colonIdx)
      const threadTs = destination.slice(colonIdx + 1)
      console.error(`[slack] SEND → channel=${channel} thread_ts=${threadTs}`)
      await this.app.client.chat.postMessage({
        channel,
        text,
        thread_ts: threadTs,
      })
    } else {
      console.error(`[slack] SEND → channel=${destination} (no thread)`)
      await this.app.client.chat.postMessage({
        channel: destination,
        text,
      })
    }
  }

  private async getDMChannel(userId: string): Promise<string> {
    const cached = this.dmChannelCache.get(userId)
    if (cached) return cached

    try {
      const result = await this.app.client.conversations.open({ users: userId })
      const channelId = result.channel?.id
      if (channelId) {
        this.dmChannelCache.set(userId, channelId)
        return channelId
      }
    } catch (err) {
      console.error(`[slack] WARN: Could not open DM with ${userId}: ${err}`)
    }

    // Fallback: reply in the same channel
    return userId
  }

  private buildThreadLink(channel: string, threadTs: string): string {
    if (!this.teamDomain) return `#channel:${channel}`
    const tsForUrl = threadTs.replace('.', '')
    return `https://${this.teamDomain}.slack.com/archives/${channel}/p${tsForUrl}`
  }

  private async downloadSlackFile(url: string, fileName: string): Promise<string> {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.botToken}` },
    })
    const buffer = Buffer.from(await response.arrayBuffer())
    const filePath = join(this.inboxDir, `${Date.now()}-${fileName}`)
    writeFileSync(filePath, buffer)
    return filePath
  }

  private async transcribeAudio(filePath: string): Promise<string> {
    const { readFileSync } = await import('fs')
    const file = readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', new Blob([file]), filePath.split('/').pop()!)
    formData.append('model', 'whisper-1')

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: formData,
    })

    if (!res.ok) throw new Error(`Whisper API ${res.status}: ${await res.text()}`)
    const data = await res.json() as { text: string }
    return data.text
  }
}
