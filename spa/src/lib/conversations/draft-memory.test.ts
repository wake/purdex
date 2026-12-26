import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_KEYS } from '../storage/keys'

const load = async () => { vi.resetModules(); return { dm: await import('./draft-memory'), da: await import('./deck-adapter') } }

beforeEach(() => { localStorage.clear() })

describe('draft-memory persistence', () => {
  it('a written draft is read back after a restart', async () => {
    ;(await load()).dm.writeDraft('p|h|s', 'hello')
    expect((await load()).dm.readDraft('p|h|s')).toBe('hello')
  })

  it('an emptied draft is gone after a restart', async () => {
    const { dm } = await load()
    dm.writeDraft('p|h|s', 'hello'); dm.writeDraft('p|h|s', '')
    expect((await load()).dm.readDraft('p|h|s')).toBeUndefined()
  })

  it('forgetDraftsWhere clears a key this run never read', async () => {
    localStorage.setItem(`${STORAGE_KEYS.DECK_DRAFTS}:p|h|old`, JSON.stringify({ v: 'x', at: Date.now() }))
    const { dm } = await load()
    dm.forgetDraftsWhere((k) => k.startsWith('p|'))
    expect(localStorage.getItem(`${STORAGE_KEYS.DECK_DRAFTS}:p|h|old`)).toBeNull()
  })

  it('a key with an adapter-owned draft is not written to localStorage', async () => {
    const { dm, da } = await load()
    let text = ''
    da.bindAdapter('w|h|s', { draft: { read: () => text, write: (t: string) => { text = t }, forget: () => {} } } as never)
    dm.writeDraft('w|h|s', 'worker text')
    expect(localStorage.length).toBe(0)
  })
})
