// K-2b 2: prependToDraft — text goes in front of the draft (the memories), whether or not an input is mounted; listeners are told.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prependToDraft, recallHeld, subscribeRecall } from './draft-recall'
import { SendQueue, clearAllSendQueues } from './send-queue'
import type { SendOutcome } from './send'
import { clearAllDrafts, readDraft, writeDraft } from './draft-memory'
import { clearAllAttachments } from './attachment-memory'
import { clearAllCleared, clearDraft, hasCleared, undoClear } from './draft-clear'

const K = 'k'
beforeEach(() => { clearAllDrafts(); clearAllAttachments(); clearAllCleared() })

describe('prependToDraft', () => {
  it('an empty draft becomes the text; otherwise text + newline + draft', () => {
    prependToDraft(K, 'a')
    expect(readDraft(K)).toBe('a')
    prependToDraft(K, 'b')
    expect(readDraft(K)).toBe('b\na')
  })

  it('works with no input mounted (the memory holds it for the return) and tells every listener when there is one', () => {
    prependToDraft(K, 'held')
    expect(readDraft(K)).toBe('held')
    const cb = vi.fn()
    const off = subscribeRecall(K, cb)
    prependToDraft(K, 'x')
    expect(cb).toHaveBeenCalledTimes(1)
    off()
    prependToDraft(K, 'y')
    expect(cb).toHaveBeenCalledTimes(1)
    expect(readDraft(K)).toBe('y\nx\nheld')
  })

  it('typing something new ends the Esc undo window', () => {
    writeDraft(K, 'old')
    clearDraft(K)
    expect(hasCleared(K)).toBe(true)
    prependToDraft(K, 'z')
    expect(hasCleared(K)).toBe(false)
  })
})

describe('a held message that ends with a line break (#4111)', () => {
  it('prepending in front of a draft does not add a second line break when the text already ends with one', () => {
    writeDraft(K, 'typed')
    prependToDraft(K, '/up/a.pdf\n')
    expect(readDraft(K)).toBe('/up/a.pdf\ntyped')
  })
  it('a text that does not end with a line break still gets one (unchanged)', () => {
    writeDraft(K, 'typed')
    prependToDraft(K, 'held')
    expect(readDraft(K)).toBe('held\ntyped')
  })
})

describe('recallHeld with drafts that end with a separator (#4111)', () => {
  const queueOf = (...drafts: string[]) => {
    const q = new SendQueue({ submit: () => new Promise<SendOutcome>(() => {}), interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }) })
    for (const d of drafts) q.enqueue(d.trim(), { draft: d, chips: [] })
    return q
  }
  it('two messages that both end with a line break come back with one line break between them, and the queue kept them as they were', () => {
    const q = queueOf('a\n/up/a.pdf\n', 'b\n/up/b.pdf\n')
    const off = subscribeRecall(K, () => {})
    expect(recallHeld(K, q)).toBe(true)
    expect(readDraft(K)).toBe('a\n/up/a.pdf\nb\n/up/b.pdf\n')
    off(); clearAllSendQueues()
  })
  it('a message that ends with a space is joined with a line break as before', () => {
    const q = queueOf('a [Image #1] ', 'b')
    const off = subscribeRecall(K, () => {})
    recallHeld(K, q)
    expect(readDraft(K)).toBe('a [Image #1] \nb')
    off(); clearAllSendQueues()
  })
  it('the recalled text goes in front of the current draft with one line break', () => {
    const q = queueOf('/up/a.pdf\n')
    writeDraft(K, 'typed')
    const off = subscribeRecall(K, () => {})
    recallHeld(K, q)
    expect(readDraft(K)).toBe('/up/a.pdf\ntyped')
    off(); clearAllSendQueues()
  })
  it('Esc clears a draft with its trailing separator to an empty string, and Undo brings it back as it was', () => {
    writeDraft(K, 'hi [Image #1] ')
    clearDraft(K)
    expect(readDraft(K) ?? '').toBe('')
    expect(undoClear(K)).toBe('hi [Image #1] ')
    expect(readDraft(K)).toBe('hi [Image #1] ')
  })
})
