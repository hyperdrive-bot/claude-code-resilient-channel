/**
 * WebhookTransport — Simplest possible transport
 *
 * Listens for HTTP POSTs on localhost and forwards them as channel events.
 * No auth, no polling, no external dependencies. Perfect for testing
 * the self-healing protocol with curl.
 */

import type { ChannelTransport, InboundEvent } from './types.js'
import { randomUUID } from 'crypto'
import { loadKey, verify } from './auth/hmac.js'

export interface WebhookTransportOptions {
  /**
   * Filesystem path of an HMAC-SHA256 key file. When the file exists at boot
   * (`start()`), inbound POSTs MUST carry a matching `x-sender-sig` header or
   * receive HTTP 401. When the file is absent, the transport emits one
   * stderr warn-and-accept message per process.
   */
  keyPath?: string
}

export class WebhookTransport implements ChannelTransport {
  name = 'webhook'
  onEvent: (event: InboundEvent) => void = () => {}

  private port: number
  private server: ReturnType<typeof Bun.serve> | null = null
  private key: string | null = null
  private keyPath: string | null
  private warnedNoKey = false

  constructor(port = 8788, opts: WebhookTransportOptions = {}) {
    this.port = port
    this.keyPath = opts.keyPath ?? null
  }

  async start(): Promise<void> {
    if (this.keyPath) {
      this.key = loadKey(this.keyPath)
      if (this.key === null && !this.warnedNoKey) {
        console.error(
          `[webhook] WARNING: no key file at ${this.keyPath}; accepting unsigned requests`,
        )
        this.warnedNoKey = true
      }
    }
    this.server = Bun.serve({
      port: this.port,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        if (req.method !== 'POST') {
          return new Response('POST only', { status: 405 })
        }

        const body = await req.text()
        if (!body.trim()) {
          return new Response('empty body', { status: 400 })
        }

        if (this.key !== null) {
          const sig = req.headers.get('x-sender-sig') ?? ''
          if (!sig) {
            return new Response('unsigned request rejected', { status: 401 })
          }
          if (!verify(this.key, body, sig)) {
            return new Response('invalid signature', { status: 401 })
          }
        }

        const url = new URL(req.url)
        const senderId = req.headers.get('x-sender-id') || 'anonymous'
        const chatId = req.headers.get('x-chat-id') || url.searchParams.get('chat_id') || 'default'

        // Check if the body is already an InboundEvent (e.g., orchestrator relay)
        // to avoid double-wrapping. An InboundEvent has externalId + senderId + content + routing.
        let event: InboundEvent
        try {
          const parsed = JSON.parse(body)
          if (parsed.externalId && parsed.senderId && parsed.content && parsed.routing) {
            // Already an InboundEvent — use it directly, preserve routing metadata
            event = {
              externalId: parsed.externalId,
              senderId: parsed.senderId,
              content: parsed.content,
              routing: parsed.routing,
              timestamp: parsed.timestamp || new Date().toISOString(),
              ...(parsed.filePath ? { filePath: parsed.filePath } : {}),
              ...(parsed.fileName ? { fileName: parsed.fileName } : {}),
              ...(parsed.extraFiles ? { extraFiles: parsed.extraFiles } : {}),
            }
          } else {
            // JSON but not an InboundEvent — wrap normally
            event = {
              externalId: req.headers.get('x-delivery-id') || `wh-${randomUUID().slice(0, 8)}`,
              senderId,
              content: body,
              routing: { chat_id: chatId, path: url.pathname, method: req.method },
              timestamp: new Date().toISOString(),
            }
          }
        } catch {
          // Not JSON — wrap as raw text
          event = {
            externalId: req.headers.get('x-delivery-id') || `wh-${randomUUID().slice(0, 8)}`,
            senderId,
            content: body,
            routing: { chat_id: chatId, path: url.pathname, method: req.method },
            timestamp: new Date().toISOString(),
          }
        }

        this.onEvent(event)
        return new Response('ok')
      },
    })

    console.error(`[webhook] Listening on http://127.0.0.1:${this.port}`)
  }

  async stop(): Promise<void> {
    this.server?.stop()
    this.server = null
  }
}
