/**
 * WebhookTransport — Simplest possible transport
 *
 * Listens for HTTP POSTs on localhost and forwards them as channel events.
 * No auth, no polling, no external dependencies. Perfect for testing
 * the self-healing protocol with curl.
 */

import type { ChannelTransport, InboundEvent } from './types.js'
import { randomUUID } from 'crypto'

export class WebhookTransport implements ChannelTransport {
  name = 'webhook'
  onEvent: (event: InboundEvent) => void = () => {}

  private port: number
  private server: ReturnType<typeof Bun.serve> | null = null

  constructor(port = 8788) {
    this.port = port
  }

  async start(): Promise<void> {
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

        const url = new URL(req.url)
        const senderId = req.headers.get('x-sender-id') || 'anonymous'
        const chatId = req.headers.get('x-chat-id') || url.searchParams.get('chat_id') || 'default'

        const event: InboundEvent = {
          externalId: req.headers.get('x-delivery-id') || `wh-${randomUUID().slice(0, 8)}`,
          senderId,
          content: body,
          routing: {
            chat_id: chatId,
            path: url.pathname,
            method: req.method,
          },
          timestamp: new Date().toISOString(),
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
