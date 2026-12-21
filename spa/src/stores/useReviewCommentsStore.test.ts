import { describe, it, expect, beforeEach } from 'vitest'
import { useReviewCommentsStore } from './useReviewCommentsStore'
import { STORAGE_KEYS } from '../lib/storage'

const S = 's1'
const st = () => useReviewCommentsStore.getState()
const list = (sid = S) => st().byConversation[sid]?.comments ?? []
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_COMMENTS) ?? 'null')?.state.byConversation

beforeEach(() => {
  localStorage.clear()
  useReviewCommentsStore.setState({ byConversation: {} })
})

/** A saved comment. */
function saved(body = 'fix', line = 3, path = 'a.go'): string {
  const id = st().open(S, path, line, 'x := 1')
  st().setDraft(S, id, body)
  st().save(S, id)
  return id
}

describe('open / draft / save / cancel', () => {
  it('opens a card with an empty body and an empty draft; the same line asked again reuses the open new card', () => {
    const id = st().open(S, 'a.go', 3, 'x := 1')
    expect(list()).toEqual([{ id, path: 'a.go', line: 3, lineText: 'x := 1', body: '', draft: '' }])
    expect(st().open(S, 'a.go', 3, 'x := 1')).toBe(id)
    expect(list()).toHaveLength(1)
    expect(st().open(S, 'a.go', 4, 'y')).not.toBe(id)
  })

  it('saves the normalized draft as the body and closes the card', () => {
    const id = st().open(S, 'a.go', 3, 'x')
    st().setDraft(S, id, '  \n handle null  \n\n')
    st().save(S, id)
    expect(list()[0]).toMatchObject({ id, body: ' handle null' })
    expect(list()[0].draft).toBeUndefined()
  })

  it('a blank draft is a cancel: a new card goes, a saved one keeps its body', () => {
    const a = st().open(S, 'a.go', 3, 'x')
    st().setDraft(S, a, '  \n ')
    st().save(S, a)
    expect(st().byConversation[S]).toBeUndefined()
    const b = saved('keep')
    st().edit(S, b)
    st().setDraft(S, b, '')
    st().save(S, b)
    expect(list()).toMatchObject([{ id: b, body: 'keep' }])
    expect(list()[0].draft).toBeUndefined()
  })

  it('Esc: cancel returns to the last saved body, and deletes a card that never was saved', () => {
    const a = saved('keep')
    st().edit(S, a)
    expect(list()[0].draft).toBe('keep')
    st().setDraft(S, a, 'changed')
    st().cancel(S, a)
    expect(list()[0]).toMatchObject({ body: 'keep' })
    expect(list()[0].draft).toBeUndefined()
    const b = st().open(S, 'a.go', 9, 'z')
    st().cancel(S, b)
    expect(list().map((c) => c.id)).toEqual([a])
  })

  it('a conversation with no comments left is gone', () => {
    const a = saved()
    st().remove(S, a)
    expect(st().byConversation[S]).toBeUndefined()
    expect(stored()).toEqual({})
  })
})

describe('sentAt', () => {
  it('markSent / unmarkSent: unmark only clears the mark of that very send', () => {
    const a = saved('one'), b = saved('two', 4)
    st().markSent(S, [a, b], 100)
    expect(list().map((c) => c.sentAt)).toEqual([100, 100])
    st().markSent(S, [b], 200)
    st().unmarkSent(S, [a, b], 100)
    expect(list().map((c) => c.sentAt)).toEqual([undefined, 200])
  })

  it('editing text clears sentAt; saving the same text keeps it', () => {
    const a = saved('one')
    st().markSent(S, [a], 100)
    st().edit(S, a)
    st().save(S, a)
    expect(list()[0].sentAt).toBe(100)
    st().edit(S, a)
    st().setDraft(S, a, 'two')
    st().save(S, a)
    expect(list()[0]).toMatchObject({ body: 'two' })
    expect(list()[0].sentAt).toBeUndefined()
  })
})

describe('persistence', () => {
  it('an open draft is in storage, and survives a reload', () => {
    const id = st().open(S, 'a.go', 3, 'x')
    st().setDraft(S, id, 'half a thou')
    expect(stored()[S].comments[0].draft).toBe('half a thou')
    useReviewCommentsStore.setState({ byConversation: {} }) // memory lost (also rewrites storage)
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify({ state: { byConversation: { [S]: { touchedAt: Date.now(), comments: [{ id, path: 'a.go', line: 3, lineText: 'x', body: '', draft: 'half a thou' }] } } }, version: 0 }))
    void useReviewCommentsStore.persist.rehydrate()
    expect(list()[0].draft).toBe('half a thou')
  })

  it('drops bad entries and conversations untouched for 30 days on load', () => {
    const now = Date.now()
    const good = { id: 'g', path: 'a.go', line: 1, lineText: 'x', body: 'b' }
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify({ state: { byConversation: {
      fresh: { touchedAt: now, comments: [good, { id: 1 }, { ...good, id: 'h', line: 'no' }, null, { ...good, id: 'i', sentAt: 'x' }] },
      old: { touchedAt: now - 31 * 86_400_000, comments: [good] },
      junk: 'nope',
    } }, version: 0 }))
    void useReviewCommentsStore.persist.rehydrate()
    expect(Object.keys(st().byConversation)).toEqual(['fresh'])
    expect(list('fresh').map((c) => c.id)).toEqual(['g'])
  })
})

describe('a conversation in use past 30 days', () => {
  it('keeps a draft this window has open: the first key after a month does not delete it', () => {
    const id = st().open(S, 'a.go', 3, 'x')
    st().setDraft(S, id, 'half')
    const m = stored()
    m[S].touchedAt = Date.now() - 31 * 86_400_000
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify({ state: { byConversation: m }, version: 0 }))
    st().setDraft(S, id, 'half a')
    expect(list()[0].draft).toBe('half a')
  })
})

describe('two windows', () => {
  /** The other window writes storage; this window's memory has not heard yet. */
  const otherWindowWrites = (mutate: (m: Record<string, { comments: Array<Record<string, unknown>> }>) => void) => {
    const m = stored()
    mutate(m)
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify({ state: { byConversation: m }, version: 0 }))
  }

  it('B edits another comment after A marked one sent: both results stay', () => {
    const a = saved('one'), b = saved('two', 4)
    otherWindowWrites((m) => { m[S].comments.find((c) => c.id === a)!.sentAt = 500 })
    st().edit(S, b)
    expect(list().find((c) => c.id === a)!.sentAt).toBe(500)
    expect(stored()[S].comments.find((c: { id: string }) => c.id === a).sentAt).toBe(500)
    expect(list().find((c) => c.id === b)!.draft).toBe('two')
  })

  it('A marks sent after B typed a new body: B\'s text stays', () => {
    const a = saved('one'), b = saved('two', 4)
    otherWindowWrites((m) => { m[S].comments.find((c) => c.id === b)!.body = 'two, reworded' })
    st().markSent(S, [a], 700)
    expect(list().find((c) => c.id === b)!.body).toBe('two, reworded')
    expect(list().find((c) => c.id === a)!.sentAt).toBe(700)
  })
})
