// Lifted from cortextos/src/hooks/index.ts (Steal #4 — callback resolver).
// See docs/research/cortextos-vs-resilient-channel/ARCHITECTURE-SEVEN-STEALS.md §"Steal 4".
/**
 * Telegram callback parsing + resolution (Story 3.1).
 *
 * `parseCallback(data)` decodes the inline-keyboard `callback_data` strings
 * produced by `keyboards.ts`. `handleCallback(query, pending, bot)` walks the
 * three flow paths:
 *
 *   select  → resolve immediately (single-select terminal)
 *   toggle  → mutate pending entry's selected set, re-render keyboard
 *   submit  → resolve with the accumulated multi-select set
 *
 * Every path always calls `bot.answerCallbackQuery(query.id)` to suppress
 * Telegram's spinner — even on unknown questionId / unknown kind. That is
 * cosmetic only; it never short-circuits the dedup audit pipeline.
 */

import type TelegramBot from 'node-telegram-bot-api'
import { buildMultiSelectKeyboard } from './keyboards.js'

export type CallbackKind = 'select' | 'toggle' | 'submit'

export interface ParsedCallback {
  kind: CallbackKind
  questionId: string
  optionId?: string
}

/**
 * Minimal contract — the slice of `PendingApprovals` we actually need.
 * Defined as an interface here to keep the cross-package import surface
 * narrow and to make unit-testing trivial without a full instance.
 */
export interface CallbackPending {
  get(questionId: string): Readonly<{
    questionId: string
    sessionId: string
    options: Array<{ id: string; label: string }>
    multiSelect: boolean
    selected: ReadonlySet<string>
  }> | null
  toggle(questionId: string, optionId: string): boolean
  resolve(
    questionId: string,
    selected: string[],
    decidedBy: string,
  ): 'resolved' | 'duplicate' | 'unknown'
  recordUnknown(questionId: string): void
  recordDuplicate(questionId: string): void
}

const SELECT_PREFIX = 'approval:'
const TOGGLE_PREFIX = 'approval-toggle:'
const SUBMIT_PREFIX = 'approval-submit:'

/**
 * Decode a `callback_data` string. Throws on unknown prefix so callers can
 * `try/catch` and route to a generic "unknown callback" handler — matches
 * cortextos's behaviour.
 */
export function parseCallback(data: string): ParsedCallback {
  if (data.startsWith(SELECT_PREFIX)) {
    const rest = data.slice(SELECT_PREFIX.length)
    const colon = rest.indexOf(':')
    if (colon < 0) throw new Error(`malformed callback: ${data}`)
    return {
      kind: 'select',
      questionId: rest.slice(0, colon),
      optionId: rest.slice(colon + 1),
    }
  }
  if (data.startsWith(TOGGLE_PREFIX)) {
    const rest = data.slice(TOGGLE_PREFIX.length)
    const colon = rest.indexOf(':')
    if (colon < 0) throw new Error(`malformed callback: ${data}`)
    return {
      kind: 'toggle',
      questionId: rest.slice(0, colon),
      optionId: rest.slice(colon + 1),
    }
  }
  if (data.startsWith(SUBMIT_PREFIX)) {
    return {
      kind: 'submit',
      questionId: data.slice(SUBMIT_PREFIX.length),
    }
  }
  throw new Error('unknown callback kind')
}

export interface HandleCallbackOptions {
  /** Bot instance — used for `answerCallbackQuery` and (toggle) keyboard re-render. */
  bot?: Pick<TelegramBot, 'answerCallbackQuery' | 'editMessageReplyMarkup'>
}

export type HandleCallbackResult =
  | { kind: 'resolved' | 'duplicate' | 'unknown' | 'toggle' | 'malformed' }

/**
 * Route a Telegram `callback_query` through the pending-approvals map.
 *
 * The function never throws — malformed callback_data lands as `'malformed'`
 * after the answerCallbackQuery best-effort. Every branch calls the spinner
 * suppressor first.
 */
export async function handleCallback(
  query: TelegramBot.CallbackQuery,
  pending: CallbackPending,
  opts: HandleCallbackOptions = {},
): Promise<HandleCallbackResult> {
  const { bot } = opts
  const ack = async () => {
    if (!bot) return
    try {
      await bot.answerCallbackQuery(query.id)
    } catch {
      // Cosmetic — never block the resolution path on Telegram API hiccups.
    }
  }

  const data = query.data
  if (typeof data !== 'string' || !data) {
    await ack()
    return { kind: 'malformed' }
  }

  let parsed: ParsedCallback
  try {
    parsed = parseCallback(data)
  } catch {
    await ack()
    return { kind: 'malformed' }
  }

  await ack()

  const decidedBy = String(query.from?.id ?? 'unknown')

  if (parsed.kind === 'select') {
    if (!parsed.optionId) return { kind: 'malformed' }
    const outcome = pending.resolve(parsed.questionId, [parsed.optionId], decidedBy)
    if (outcome === 'unknown') {
      pending.recordUnknown(parsed.questionId)
      return { kind: 'unknown' }
    }
    if (outcome === 'duplicate') {
      pending.recordDuplicate(parsed.questionId)
      return { kind: 'duplicate' }
    }
    return { kind: 'resolved' }
  }

  if (parsed.kind === 'toggle') {
    if (!parsed.optionId) return { kind: 'malformed' }
    const ok = pending.toggle(parsed.questionId, parsed.optionId)
    if (!ok) {
      pending.recordUnknown(parsed.questionId)
      return { kind: 'unknown' }
    }
    // Best-effort keyboard re-render. The originating message is identified
    // by the chat_id + message_id on `query.message`; ignore if the bot
    // can't edit (e.g. message was deleted by the user).
    if (bot && query.message) {
      const entry = pending.get(parsed.questionId)
      if (entry) {
        try {
          await bot.editMessageReplyMarkup(
            buildMultiSelectKeyboard(parsed.questionId, entry.options, entry.selected),
            {
              chat_id: query.message.chat.id,
              message_id: query.message.message_id,
            },
          )
        } catch {
          // Telegram rejects edits to deleted/expired messages — non-fatal.
        }
      }
    }
    return { kind: 'toggle' }
  }

  // submit
  const entry = pending.get(parsed.questionId)
  if (!entry) {
    pending.recordUnknown(parsed.questionId)
    return { kind: 'unknown' }
  }
  const outcome = pending.resolve(
    parsed.questionId,
    Array.from(entry.selected),
    decidedBy,
  )
  if (outcome === 'unknown') {
    pending.recordUnknown(parsed.questionId)
    return { kind: 'unknown' }
  }
  if (outcome === 'duplicate') {
    pending.recordDuplicate(parsed.questionId)
    return { kind: 'duplicate' }
  }
  return { kind: 'resolved' }
}
