// Lifted from cortextos/src/hooks/index.ts (Steal #4 — inline-keyboard helpers).
// See docs/research/cortextos-vs-resilient-channel/ARCHITECTURE-SEVEN-STEALS.md §"Steal 4".
/**
 * Inline-keyboard builders for the Telegram approval flow (Story 3.1).
 *
 * Callback-data encoding:
 *   approval:<questionId>:<optionId>          single-select pick (terminal)
 *   approval-toggle:<questionId>:<optionId>   multi-select toggle (non-terminal)
 *   approval-submit:<questionId>              multi-select submit (terminal)
 *
 * Telegram caps `callback_data` at 64 bytes. UUID v4 = 36 chars; the longest
 * encoded form is `approval-toggle:<36>:<oid>` so option ids should stay short
 * (≤ 10 chars is safe).
 */

import type TelegramBot from 'node-telegram-bot-api'

export interface KeyboardOption {
  id: string
  label: string
}

/** Single-select: one row per option, callback_data = `approval:<qid>:<oid>`. */
export function buildSingleSelectKeyboard(
  questionId: string,
  options: KeyboardOption[],
): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: options.map((opt) => [
      {
        text: opt.label,
        callback_data: `approval:${questionId}:${opt.id}`,
      },
    ]),
  }
}

/**
 * Multi-select: each option toggles via `approval-toggle:<qid>:<oid>`.
 * A trailing single-row submit button (built by `buildSubmitRow`) is appended
 * so the user can finalise the selection.
 *
 * `selected` carries the option ids currently selected; matching options get a
 * `[x] ` prefix on their label, others get `[ ] `.
 */
export function buildMultiSelectKeyboard(
  questionId: string,
  options: KeyboardOption[],
  selected: ReadonlySet<string> | string[],
): TelegramBot.InlineKeyboardMarkup {
  const selectedSet = selected instanceof Set ? selected : new Set(selected)
  const optionRows: TelegramBot.InlineKeyboardButton[][] = options.map((opt) => [
    {
      text: `${selectedSet.has(opt.id) ? '[x] ' : '[ ] '}${opt.label}`,
      callback_data: `approval-toggle:${questionId}:${opt.id}`,
    },
  ])
  return {
    inline_keyboard: [...optionRows, ...buildSubmitRow(questionId).inline_keyboard],
  }
}

/** Single-row submit button (multi-select terminator). */
export function buildSubmitRow(questionId: string): TelegramBot.InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: '✅ Submit',
          callback_data: `approval-submit:${questionId}`,
        },
      ],
    ],
  }
}
