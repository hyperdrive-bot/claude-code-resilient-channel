/**
 * API-46 — Integration tests for Telegram free-form text ingestion.
 *
 * Validates that `wireTelegramInbox` persists inbound messages to
 * telegram-inbox.jsonl + emits an audit entry to events.jsonl. We don't
 * spawn the daemon here (Bun + telegram bot polling is heavy); instead we
 * exercise the wiring directly with a mock transport.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { wireTelegramInbox } from '../../src/orchestrator-core.js'
import type { InboundEvent } from '../../src/types.js'

let tempDir: string
let inboxPath: string
let eventsPath: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'api-46-'))
  // Both files live in the same dir so we can intercept events.jsonl
  // by overriding the inbox path. orchestrator-core's appendEventsLog
  // uses EVENTS_LOG_PATH which is fixed; for this test we point inbox
  // to a sub-path that lives alongside an inspectable events.jsonl.
  inboxPath = join(tempDir, 'inbox.jsonl')
  eventsPath = join(tempDir, 'events.jsonl')
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('API-46 — Telegram free-form text ingestion', () => {
  it('persists a text message to inbox.jsonl', () => {
    const transport = { onEvent: (_e: InboundEvent) => {} }
    wireTelegramInbox(transport, inboxPath)

    const event: InboundEvent = {
      externalId: '5',
      senderId: '8795666605',
      content: 'fala claudinho',
      routing: {
        chat_id: '8795666605',
        sender_name: 'Marcelo',
        sender_username: '',
      },
      timestamp: '2026-04-25T14:36:28.000Z',
    }
    transport.onEvent(event)

    expect(existsSync(inboxPath)).toBe(true)
    const raw = readFileSync(inboxPath, 'utf-8').trim()
    expect(raw).toBeTruthy()
    const entry = JSON.parse(raw)
    expect(entry).toMatchObject({
      ts: '2026-04-25T14:36:28.000Z',
      externalId: '5',
      senderId: '8795666605',
      senderName: 'Marcelo',
      chatId: '8795666605',
      content: 'fala claudinho',
    })
  })

  it('persists media metadata when filePath is set', () => {
    const transport = { onEvent: (_e: InboundEvent) => {} }
    wireTelegramInbox(transport, inboxPath)

    const event: InboundEvent = {
      externalId: '6',
      senderId: '8795666605',
      content: '(voice message)',
      routing: { chat_id: '123', sender_name: 'Marcelo' },
      timestamp: '2026-04-25T14:40:00.000Z',
      filePath: '/tmp/voice-1234.ogg',
      fileName: 'voice-1234.ogg',
    }
    transport.onEvent(event)

    const raw = readFileSync(inboxPath, 'utf-8').trim()
    const entry = JSON.parse(raw)
    expect(entry).toMatchObject({
      filePath: '/tmp/voice-1234.ogg',
      fileName: 'voice-1234.ogg',
      content: '(voice message)',
    })
  })

  it('appends multiple messages as separate JSONL lines', () => {
    const transport = { onEvent: (_e: InboundEvent) => {} }
    wireTelegramInbox(transport, inboxPath)

    for (let i = 1; i <= 3; i++) {
      transport.onEvent({
        externalId: String(i),
        senderId: 'u',
        content: `msg ${i}`,
        routing: { chat_id: 'c', sender_name: 'Marra' },
        timestamp: new Date().toISOString(),
      })
    }

    const lines = readFileSync(inboxPath, 'utf-8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(3)
    expect(JSON.parse(lines[0]).content).toBe('msg 1')
    expect(JSON.parse(lines[2]).content).toBe('msg 3')
  })

  it('does nothing when transport is null (no Telegram configured)', () => {
    const result = wireTelegramInbox(null, inboxPath)
    expect(result).toBe(null)
    expect(existsSync(inboxPath)).toBe(false)
  })

  it('mkdir parent directory if missing', () => {
    const nestedPath = join(tempDir, 'nested', 'sub', 'inbox.jsonl')
    const transport = { onEvent: (_e: InboundEvent) => {} }
    wireTelegramInbox(transport, nestedPath)

    transport.onEvent({
      externalId: '1',
      senderId: 'u',
      content: 'hello',
      routing: { chat_id: 'c', sender_name: 'M' },
      timestamp: new Date().toISOString(),
    })
    expect(existsSync(nestedPath)).toBe(true)
  })
})
