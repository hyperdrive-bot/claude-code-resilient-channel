import { describe, expect, it, vi } from 'vitest'
import {
  parseCallback,
  handleCallback,
  type CallbackPending,
} from '../../../../src/transports/telegram/callbacks.js'

const QID = '33333333-3333-4333-8333-333333333333'

describe('parseCallback', () => {
  it('decodes single-select', () => {
    expect(parseCallback(`approval:${QID}:allow`)).toEqual({
      kind: 'select',
      questionId: QID,
      optionId: 'allow',
    })
  })
  it('decodes multi-select toggle', () => {
    expect(parseCallback(`approval-toggle:${QID}:main`)).toEqual({
      kind: 'toggle',
      questionId: QID,
      optionId: 'main',
    })
  })
  it('decodes multi-select submit', () => {
    expect(parseCallback(`approval-submit:${QID}`)).toEqual({
      kind: 'submit',
      questionId: QID,
    })
  })
  it('throws on unknown kind', () => {
    expect(() => parseCallback('something:weird')).toThrow(/unknown callback kind/)
  })
  it('throws on malformed select (missing optionId separator)', () => {
    expect(() => parseCallback(`approval:${QID}`)).toThrow(/malformed/)
  })
})

function fakePending(initial: {
  questionId: string
  options: Array<{ id: string; label: string }>
  multiSelect: boolean
  selected?: string[]
}): {
  pending: CallbackPending
  resolves: Array<{ questionId: string; selected: string[]; decidedBy: string }>
  unknowns: string[]
  duplicates: string[]
  toggles: number
} {
  const resolves: Array<{ questionId: string; selected: string[]; decidedBy: string }> = []
  const unknowns: string[] = []
  const duplicates: string[] = []
  const selectedSet = new Set(initial.selected ?? [])
  let toggles = 0
  let removed = false
  const pending: CallbackPending = {
    get(qid) {
      if (removed || qid !== initial.questionId) return null
      return {
        questionId: initial.questionId,
        sessionId: 'sess-test',
        options: initial.options,
        multiSelect: initial.multiSelect,
        selected: selectedSet,
      }
    },
    toggle(qid, oid) {
      if (removed || qid !== initial.questionId) return false
      if (!initial.multiSelect) return false
      if (selectedSet.has(oid)) selectedSet.delete(oid)
      else selectedSet.add(oid)
      toggles++
      return true
    },
    resolve(qid, selected, decidedBy) {
      if (removed || qid !== initial.questionId) return 'unknown'
      removed = true
      resolves.push({ questionId: qid, selected, decidedBy })
      return 'resolved'
    },
    recordUnknown(qid) {
      unknowns.push(qid)
    },
    recordDuplicate(qid) {
      duplicates.push(qid)
    },
  }
  return {
    pending,
    resolves,
    unknowns,
    duplicates,
    get toggles() {
      return toggles
    },
  } as ReturnType<typeof fakePending>
}

function makeQuery(data: string, fromId: number = 12345): any {
  return {
    id: 'cb-1',
    data,
    from: { id: fromId },
    message: {
      message_id: 1,
      chat: { id: 999 },
    },
  }
}

const fakeBot = {
  answerCallbackQuery: vi.fn(async () => true),
  editMessageReplyMarkup: vi.fn(async () => true),
}

describe('handleCallback', () => {
  it('routes single-select to resolve and answers the spinner', async () => {
    fakeBot.answerCallbackQuery.mockClear()
    const f = fakePending({
      questionId: QID,
      options: [{ id: 'allow', label: 'Allow' }],
      multiSelect: false,
    })
    const result = await handleCallback(
      makeQuery(`approval:${QID}:allow`),
      f.pending,
      { bot: fakeBot as any },
    )
    expect(result.kind).toBe('resolved')
    expect(f.resolves).toHaveLength(1)
    expect(f.resolves[0].decidedBy).toBe('12345')
    expect(fakeBot.answerCallbackQuery).toHaveBeenCalledWith('cb-1')
  })

  it('routes multi-select toggle to pending.toggle and re-renders the keyboard', async () => {
    fakeBot.editMessageReplyMarkup.mockClear()
    const f = fakePending({
      questionId: QID,
      options: [{ id: 'main', label: 'main' }],
      multiSelect: true,
    })
    const result = await handleCallback(
      makeQuery(`approval-toggle:${QID}:main`),
      f.pending,
      { bot: fakeBot as any },
    )
    expect(result.kind).toBe('toggle')
    expect(fakeBot.editMessageReplyMarkup).toHaveBeenCalledTimes(1)
  })

  it('routes multi-select submit to resolve with accumulated set', async () => {
    const f = fakePending({
      questionId: QID,
      options: [
        { id: 'main', label: 'main' },
        { id: 'dev', label: 'dev' },
      ],
      multiSelect: true,
      selected: ['main', 'dev'],
    })
    const result = await handleCallback(
      makeQuery(`approval-submit:${QID}`),
      f.pending,
      { bot: fakeBot as any },
    )
    expect(result.kind).toBe('resolved')
    expect(f.resolves[0].selected.sort()).toEqual(['dev', 'main'])
  })

  it('classifies unknown questionId on select', async () => {
    const f = fakePending({
      questionId: 'other',
      options: [{ id: 'a', label: 'A' }],
      multiSelect: false,
    })
    const result = await handleCallback(
      makeQuery(`approval:${QID}:a`),
      f.pending,
      { bot: fakeBot as any },
    )
    expect(result.kind).toBe('unknown')
    expect(f.unknowns).toContain(QID)
  })

  it('returns malformed for non-string callback data', async () => {
    const result = await handleCallback(
      { id: 'cb-2', from: { id: 1 } } as any,
      fakePending({
        questionId: QID,
        options: [{ id: 'a', label: 'A' }],
        multiSelect: false,
      }).pending,
      { bot: fakeBot as any },
    )
    expect(result.kind).toBe('malformed')
  })
})
