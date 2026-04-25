import { describe, expect, it } from 'vitest'
import {
  buildSingleSelectKeyboard,
  buildMultiSelectKeyboard,
  buildSubmitRow,
} from '../../../../src/transports/telegram/keyboards.js'

const QID = '33333333-3333-4333-8333-333333333333'

describe('buildSingleSelectKeyboard', () => {
  it('renders one row per option with approval: prefix', () => {
    const kb = buildSingleSelectKeyboard(QID, [
      { id: 'allow', label: 'Allow' },
      { id: 'deny', label: 'Deny' },
    ])
    expect(kb.inline_keyboard).toHaveLength(2)
    expect(kb.inline_keyboard[0][0].callback_data).toBe(`approval:${QID}:allow`)
    expect(kb.inline_keyboard[0][0].text).toBe('Allow')
    expect(kb.inline_keyboard[1][0].callback_data).toBe(`approval:${QID}:deny`)
  })
})

describe('buildMultiSelectKeyboard', () => {
  it('prefixes [x] / [ ] based on the selected set and includes a submit row', () => {
    const kb = buildMultiSelectKeyboard(
      QID,
      [
        { id: 'main', label: 'main' },
        { id: 'dev', label: 'dev' },
      ],
      new Set(['main']),
    )
    expect(kb.inline_keyboard[0][0].text).toBe('[x] main')
    expect(kb.inline_keyboard[0][0].callback_data).toBe(`approval-toggle:${QID}:main`)
    expect(kb.inline_keyboard[1][0].text).toBe('[ ] dev')
    expect(kb.inline_keyboard[1][0].callback_data).toBe(`approval-toggle:${QID}:dev`)
    // Submit row appended last.
    const submit = kb.inline_keyboard[2][0]
    expect(submit.callback_data).toBe(`approval-submit:${QID}`)
    expect(submit.text).toMatch(/Submit/)
  })

  it('accepts an array as `selected` (not just Set)', () => {
    const kb = buildMultiSelectKeyboard(
      QID,
      [{ id: 'a', label: 'A' }],
      ['a'],
    )
    expect(kb.inline_keyboard[0][0].text).toBe('[x] A')
  })
})

describe('buildSubmitRow', () => {
  it('returns a single-row markup', () => {
    const kb = buildSubmitRow(QID)
    expect(kb.inline_keyboard).toHaveLength(1)
    expect(kb.inline_keyboard[0]).toHaveLength(1)
    expect(kb.inline_keyboard[0][0].callback_data).toBe(`approval-submit:${QID}`)
  })
})
