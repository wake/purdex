import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEditorStore } from '../stores/useEditorStore'
import { useUndoToast } from '../stores/useUndoToast'
import type { DraftBox, EditorDraft } from './editor-drafts'
import { dropEditorDraft, flushEditorDrafts, handOverEditorDrafts, startEditorDrafts, takeBackEditorDrafts, takeEditorDraft } from './editor-draft-sync'

const K = 'k1'
const stat = { size: 1, mtime: 1 }
const store = () => useEditorStore.getState()
const buf = () => store().buffers[K]

let calls: string[]
let puts: Array<Omit<EditorDraft, 'at'>>
let putImpl: () => Promise<void>
let handOverImpl: () => Promise<void>
let handedOver: Array<Omit<EditorDraft, 'at'>>
let taken: Array<{ key: string; accepted: boolean | undefined }>
let box: DraftBox
let stop: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  calls = []; puts = []; handedOver = []; taken = []
  putImpl = async () => {}
  handOverImpl = async () => {}
  box = {
    put: async (d) => { calls.push(`put:${d.key}`); puts.push(d); return putImpl() },
    remove: async (k) => { calls.push(`remove:${k}`) },
    take: async (key, accept) => { taken.push({ key, accepted: accept?.({} as EditorDraft) }); return undefined },
    handOver: async (d) => { handedOver.push(d); return handOverImpl() },
    close: vi.fn(),
  }
  store().clearAllBuffers()
  useUndoToast.setState({ toast: null, notice: null })
  store().openBuffer(K, 'base', { language: 'plaintext' }, stat)
  stop = startEditorDrafts(box)
})
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.restoreAllMocks() })

describe('editor draft sync', () => {
  it('writes 500 ms after typing stops, with the buffer as it is then', async () => {
    store().updateContent(K, 'typed')
    await vi.advanceTimersByTimeAsync(499)
    expect(puts).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(puts).toEqual([{ key: K, content: 'typed', savedContent: 'base', encoding: 'utf8', lastStat: stat }])
  })

  it('writes at least every 2 s while typing goes on', async () => {
    for (let i = 0; i < 7; i++) { store().updateContent(K, `t${i}`); await vi.advanceTimersByTimeAsync(300) }
    expect(puts.length).toBe(1) // at 2.0 s, not pushed back by the typing
    expect(puts[0].content).toBe('t6')
  })

  it('typing back to the original writes nothing and removes, cancelling the wait', async () => {
    store().updateContent(K, 'typed')
    store().updateContent(K, 'base')
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toEqual([`remove:${K}`])
  })

  it('a save removes; typing during the save stays dirty and writes again on the new base', async () => {
    store().updateContent(K, 'a')
    store().markSaved(K, { size: 2, mtime: 2 })
    expect(calls).toEqual([`remove:${K}`])
    store().updateContent(K, 'ab')
    store().markSaved(K, { size: 3, mtime: 3 }, 'a') // saved 'a' while 'ab' was typed
    expect(calls).toEqual([`remove:${K}`]) // no second remove: still dirty
    await vi.advanceTimersByTimeAsync(500)
    expect(puts.at(-1)).toMatchObject({ content: 'ab', savedContent: 'a', lastStat: { size: 3, mtime: 3 } })
  })

  it.each([
    ['reloadBuffer', () => store().reloadBuffer(K, 'disk', stat)],
    ['closeBuffer', () => store().closeBuffer(K)],
  ])('%s removes', async (_n, act) => {
    store().updateContent(K, 'typed')
    act()
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toEqual([`remove:${K}`])
  })

  it('a dirty rename removes the old key and writes the new one', async () => {
    store().updateContent(K, 'typed')
    store().renameBuffer(K, 'k2')
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toEqual([`remove:${K}`, 'put:k2'])
  })

  it('writes nothing for read-only or clean buffers', async () => {
    store().openBuffer('ro', 'x', { language: 'plaintext', readOnly: true })
    // Set by hand: the store refuses to edit a read-only buffer, so typing into it would prove nothing here.
    useEditorStore.setState((s) => ({ buffers: { ...s.buffers, ro: { ...s.buffers.ro, content: 'y', isDirty: true } } }))
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toEqual([])
  })

  it('removes at once, behind a put still in flight', async () => {
    let finish!: () => void
    putImpl = () => new Promise<void>((r) => { finish = r })
    store().updateContent(K, 'typed')
    await vi.advanceTimersByTimeAsync(500)
    store().markSaved(K, stat)
    expect(calls).toEqual([`put:${K}`, `remove:${K}`])
    finish()
  })

  it('tells of a failed put once, and editing goes on', async () => {
    putImpl = async () => { throw new Error('quota') }
    store().updateContent(K, 'a')
    await vi.advanceTimersByTimeAsync(500)
    const first = useUndoToast.getState().toast
    expect(first?.message).toBeTruthy()
    useUndoToast.setState({ toast: null })
    store().updateContent(K, 'ab')
    await vi.advanceTimersByTimeAsync(500)
    expect(puts.length).toBe(2)
    expect(useUndoToast.getState().toast).toBeNull()
    expect(buf().content).toBe('ab')
  })

  it('flush writes what is waiting and resolves after the write', async () => {
    let done = false
    putImpl = async () => { await new Promise((r) => setTimeout(r, 100)); done = true }
    store().updateContent(K, 'typed')
    const p = flushEditorDrafts()
    expect(puts.length).toBe(1)
    await vi.advanceTimersByTimeAsync(100)
    await p
    expect(done).toBe(true)
  })

  it('the page going away writes what is waiting at once', () => {
    store().updateContent(K, 'typed')
    window.dispatchEvent(new Event('pagehide'))
    expect(puts.map((d) => d.content)).toEqual(['typed'])
  })

  it('a new baseline alone is written: a draft on an old one would come back as a conflict', async () => {
    store().updateContent(K, 'typed')
    await vi.advanceTimersByTimeAsync(500)
    store().setBaseline(K, { size: 9, mtime: 9 })
    await vi.advanceTimersByTimeAsync(500)
    expect(puts.map((d) => d.lastStat)).toEqual([stat, { size: 9, mtime: 9 }])
  })

  it('writes nothing after stop', async () => {
    store().updateContent(K, 'typed')
    stop!(); stop = undefined
    store().updateContent(K, 'typed more')
    await vi.advanceTimersByTimeAsync(3000)
    expect(puts).toEqual([])
    expect(box.close).toHaveBeenCalled()
    expect(takeEditorDraft(K, () => true)).toBeUndefined()
  })

  it('before start, take answers undefined synchronously', () => {
    stop!(); stop = undefined
    expect(takeEditorDraft(K, () => true)).toBeUndefined()
    expect(() => dropEditorDraft(K)).not.toThrow()
  })

  it('handing over: the buffer as it is now goes, the waiting write is cancelled, a clean key is skipped', async () => {
    store().openBuffer('k2', 'x', { language: 'plaintext' }, stat)
    store().updateContent(K, 'typed')
    await handOverEditorDrafts([K, 'k2', 'gone'])
    expect(handedOver).toEqual([{ key: K, content: 'typed', savedContent: 'base', encoding: 'utf8', lastStat: stat }])
    await vi.advanceTimersByTimeAsync(3000)
    expect(puts).toEqual([])
  })

  it('handing over nothing is an already finished promise', async () => {
    await expect(handOverEditorDrafts([])).resolves.toBeUndefined()
    expect(handedOver).toEqual([])
  })

  it('one hand-over failing rejects', async () => {
    store().updateContent(K, 'typed')
    handOverImpl = () => Promise.reject(new Error('full'))
    await expect(handOverEditorDrafts([K])).rejects.toThrow('full')
  })

  it('taking back asks the box for every key and accepts', async () => {
    takeBackEditorDrafts([K, 'k2'])
    expect(taken).toEqual([{ key: K, accepted: true }, { key: 'k2', accepted: true }])
  })

  it('before start: hand-over answers undefined synchronously and taking back does nothing', () => {
    stop!(); stop = undefined
    expect(handOverEditorDrafts([K])).toBeUndefined()
    expect(() => takeBackEditorDrafts([K])).not.toThrow()
  })
})
