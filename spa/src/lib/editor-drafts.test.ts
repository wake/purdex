import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDB } from 'idb'
import { closeAllIDB } from './storage/idb'
import { FakeLockManager, navigatorWithLocks } from './storage/__tests__/fake-web-locks'
import { openDraftBox, type DraftBox, type EditorDraft } from './editor-drafts'

const DB = 'pdx-editor-drafts'
const draft = (over: Partial<Omit<EditorDraft, 'at'>> = {}): Omit<EditorDraft, 'at'> => ({
  key: 'k', content: 'new', savedContent: 'old', encoding: 'utf8', lastStat: { size: 3, mtime: 1, stamp: 's', sha256: 'h' }, ...over,
})
const settle = () => new Promise((r) => setTimeout(r, 0))
const tick = () => new Promise<void>((r) => { const id = setInterval(() => { clearInterval(id); r() }, 0) }) // real time even under the fake setTimeout

// Same-name instances hear each other, never themselves; delivery is async like the real one.
class FakeChannel {
  static all = new Set<FakeChannel>()
  onmessage: ((e: { data: unknown }) => void) | null = null
  readonly name: string
  constructor(name: string) { this.name = name; FakeChannel.all.add(this) }
  postMessage(data: unknown) {
    for (const c of FakeChannel.all) if (c !== this && c.name === this.name) queueMicrotask(() => c.onmessage?.({ data }))
  }
  close() { FakeChannel.all.delete(this) }
}

const boxes: DraftBox[] = []
const open = (id: string) => { const b = openDraftBox(id); boxes.push(b); return b }
const rows = async () => {
  const db = await openDB(DB, 1)
  const all = await db.getAll('drafts') as (EditorDraft & { owner: string })[]
  db.close()
  return all
}

afterEach(async () => {
  boxes.splice(0).forEach((b) => b.close())
  FakeChannel.all.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks() // a spy left on FakeChannel would hand its old calls to the next test that spies
  await settle()
  await closeAllIDB()
  const db = await openDB(DB, 1)
  await db.clear('drafts')
  db.close()
})

const withLocks = () => { const locks = new FakeLockManager(); vi.stubGlobal('navigator', navigatorWithLocks(locks)); return locks }
const withChannel = () => vi.stubGlobal('BroadcastChannel', FakeChannel)

function commonSuite() {
  it('put then take returns the same draft; a second put overwrites', async () => {
    const a = open('a')
    await a.put(draft())
    await a.put(draft({ content: 'newer', lastStat: null }))
    const got = await a.take('k')
    expect(got?.content).toBe('newer')
    expect(got?.lastStat).toBeNull()
    await a.put(draft())
    expect((await a.take('k'))?.lastStat).toEqual({ size: 3, mtime: 1, stamp: 's', sha256: 'h' })
    expect(await rows()).toHaveLength(1)
  })
  it('a draft the caller declines stays as it is', async () => {
    const a = open('a')
    await a.put(draft())
    const accept = vi.fn<(d: EditorDraft) => boolean>(() => false)
    expect(await a.take('k', accept)).toBeUndefined()
    expect(accept.mock.calls.map(([d]) => d.content)).toEqual(['new'])
    expect((await a.take('k'))?.content).toBe('new')
  })
  it('remove deletes; removing a missing key does not throw', async () => {
    const a = open('a')
    await a.put(draft())
    await a.remove('k')
    expect(await a.take('k')).toBeUndefined()
    await expect(a.remove('nope')).resolves.toBeUndefined()
  })
  it('the connection closed under the box (another version upgrading, the browser reclaiming it): the next call opens a new one', async () => {
    const a = open('a')
    await a.put(draft())
    await closeAllIDB()
    await a.put(draft({ content: 'after' }))
    expect((await a.take('k'))?.content).toBe('after')
  })
  it('remove only deletes own draft', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft({ content: 'A' }))
    await b.put(draft({ content: 'B' }))
    await a.remove('k')
    expect((await rows()).map((r) => r.owner)).toEqual(['b'])
  })
  it('handOver: this window\'s own copy goes, one ownerless draft with the given content stays', async () => {
    const a = open('a')
    await a.put(draft({ content: 'mine' }))
    await a.handOver(draft({ content: 'leaving' }))
    const all = await rows()
    expect(all.map((r) => r.owner)).toEqual(['a:moved'])
    expect(all[0].content).toBe('leaving')
  })
  it('handOver twice for one key: only the latest ownerless draft is left', async () => {
    const a = open('a')
    await a.handOver(draft({ content: 'one' }))
    await a.handOver(draft({ content: 'two' }))
    const all = await rows()
    expect(all).toHaveLength(1)
    expect(all[0].content).toBe('two')
  })
}

describe('with Web Locks', () => {
  let locks: FakeLockManager
  beforeEach(() => { vi.stubGlobal('BroadcastChannel', undefined); locks = withLocks() })
  commonSuite()

  it('handOver: the window itself can take it back', async () => {
    const a = open('a')
    await a.handOver(draft({ content: 'leaving' }))
    expect((await a.take('k', () => true))?.content).toBe('leaving')
    expect((await rows()).map((r) => r.owner)).toEqual(['a'])
  })
  it('handOver: a window takes it while the sender is still open', async () => {
    const a = open('a'), b = open('b')
    await a.handOver(draft({ content: 'leaving' }))
    expect((await b.take('k', () => true))?.content).toBe('leaving')
    expect((await rows()).map((r) => r.owner)).toEqual(['b'])
  })
  it('handOver: newer than a draft a gone window left for the same file, so it is the one taken', async () => {
    const gone = open('gone'), a = open('a'), b = open('b')
    await gone.put(draft({ content: 'left by a crash' }))
    gone.close(); await settle()
    await new Promise((r) => setTimeout(r, 5))
    await a.handOver(draft({ content: 'leaving' }))
    expect((await b.take('k'))?.content).toBe('leaving')
  })
  it("no lock to be had: a hand-over is written all the same, being nobody's from the start", async () => {
    const refusing = { request: () => Promise.reject(new DOMException('no', 'SecurityError')), query: async () => ({ held: [] }) }
    vi.stubGlobal('navigator', navigatorWithLocks(refusing as unknown as FakeLockManager))
    await open('a').handOver(draft())
    expect((await rows()).map((r) => r.owner)).toEqual(['a:moved'])
  })
  it('handOver called after a put that still waits for the lock runs after it', async () => {
    let free!: () => void
    void locks.request('pdx-editor-drafts:a', {}, () => new Promise<void>((r) => { free = r }))
    await settle()
    const a = open('a')
    const both = Promise.all([a.put(draft({ content: 'typed' })), a.handOver(draft({ content: 'leaving' }))])
    for (let i = 0; i < 20; i++) await tick()
    free()
    await both
    const all = await rows()
    expect(all.map((r) => r.owner)).toEqual(['a:moved'])
    expect(all[0].content).toBe('leaving')
  })
  it('owner still alive: not claimed, draft untouched', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    expect(await b.take('k')).toBeUndefined()
    expect((await rows()).map((r) => r.owner)).toEqual(['a'])
  })
  it('owner gone: claimed, moved to the taker, and stays its own', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close(); await settle()
    expect((await b.take('k'))?.content).toBe('new')
    expect((await rows()).map((r) => r.owner)).toEqual(['b'])
    expect((await b.take('k'))?.content).toBe('new')
  })
  it("a gone owner's draft the caller declines is not claimed: it stays for whoever asks next", async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close(); await settle()
    expect(await b.take('k', () => false)).toBeUndefined()
    expect((await rows()).map((r) => r.owner)).toEqual(['a'])
    expect((await open('c').take('k'))?.content).toBe('new')
  })
  it('two ownerless drafts: newest claimed, older left, own one preferred next time', async () => {
    const a = open('a'), c = open('c'), b = open('b')
    await a.put(draft({ content: 'old-one' }))
    await new Promise((r) => setTimeout(r, 5))
    await c.put(draft({ content: 'new-one' }))
    a.close(); c.close(); await settle()
    expect((await b.take('k'))?.content).toBe('new-one')
    expect((await rows()).map((r) => `${r.owner}:${r.content}`).sort()).toEqual(['a:old-one', 'b:new-one'])
    expect((await b.take('k'))?.content).toBe('new-one')
    expect(await rows()).toHaveLength(2)
  })
  it('two windows claiming at once: exactly one wins', async () => {
    const a = open('a'), b = open('b'), c = open('c')
    await a.put(draft())
    a.close(); await settle()
    const got = await Promise.all([b.take('k'), c.take('k')])
    expect(got.filter((g) => g !== undefined)).toHaveLength(1)
    expect(await rows()).toHaveLength(1)
  })
  it('put waits until its lock is held', async () => {
    let free!: () => void
    void locks.request('pdx-editor-drafts:a', {}, () => new Promise<void>((r) => { free = r }))
    await open('probe').take('none') // creates the database
    const a = open('a')
    const done = a.put(draft())
    await settle(); await settle()
    expect(await rows()).toHaveLength(0)
    free()
    await done
    expect(await rows()).toHaveLength(1)
  })
  it('a claim waits until the claimer holds its own lock: nobody may take the new owner for gone', async () => {
    let free!: () => void
    void locks.request('pdx-editor-drafts:b', {}, () => new Promise<void>((r) => { free = r }))
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close(); await settle()
    let got: EditorDraft | undefined
    const taking = b.take('k').then((d) => { got = d })
    for (let i = 0; i < 20; i++) await tick()
    expect((await rows()).map((r) => r.owner)).toEqual(['a'])
    expect(got).toBeUndefined()
    free()
    await taking
    expect(got?.content).toBe('new')
    expect((await rows()).map((r) => r.owner)).toEqual(['b'])
  })
  it('remove called after a put that still waits for the lock runs after it: nothing is left', async () => {
    let free!: () => void
    void locks.request('pdx-editor-drafts:a', {}, () => new Promise<void>((r) => { free = r }))
    await settle()
    const a = open('a')
    const both = Promise.all([a.put(draft()), a.remove('k')])
    for (let i = 0; i < 20; i++) await tick()
    free()
    await both
    expect(await rows()).toHaveLength(0)
  })
  it('no lock to be had: nothing is written and nothing is claimed, so no live window is taken for gone', async () => {
    const a = open('a')
    await a.put(draft())
    const refusing = { request: () => Promise.reject(new DOMException('no', 'SecurityError')), query: async () => ({ held: [] }) }
    vi.stubGlobal('navigator', navigatorWithLocks(refusing as unknown as FakeLockManager))
    const b = open('b')
    await expect(b.put(draft({ key: 'x' }))).rejects.toThrow()
    await expect(b.take('k')).rejects.toThrow()
    expect(await b.take('nobody-has-this')).toBeUndefined()
    expect((await rows()).map((r) => `${r.owner}:${r.key}`)).toEqual(['a:k'])
  })
  it('closed before its lock was granted: the lock is let go once it arrives', async () => {
    let free!: () => void
    void locks.request('pdx-editor-drafts:a', {}, () => new Promise<void>((r) => { free = r }))
    await settle()
    open('a').close()
    free(); await settle(); await settle()
    expect(locks.isHeld('pdx-editor-drafts:a')).toBe(false)
  })
  it('does not query locks when no one else has a draft for the key', async () => {
    const spy = vi.spyOn(locks, 'query')
    const a = open('a'), b = open('b')
    await a.put(draft({ key: 'other' }))
    await b.take('k')
    await b.put(draft()); await b.take('k')
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('without Web Locks, with BroadcastChannel', () => {
  beforeEach(() => { withChannel() })
  commonSuite()

  it('handOver: the window itself can take it back', async () => {
    const a = open('a')
    await a.handOver(draft({ content: 'leaving' }))
    expect((await a.take('k', () => true))?.content).toBe('leaving')
    expect((await rows()).map((r) => r.owner)).toEqual(['a'])
  })
  it('handOver: a window takes it after the wait, though the sender still answers for itself', async () => {
    const a = open('a'), b = open('b')
    await a.handOver(draft({ content: 'leaving' }))
    expect((await b.take('k', () => true))?.content).toBe('leaving')
    expect((await rows()).map((r) => r.owner)).toEqual(['b'])
  })
  it('owner answering: not claimed', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    expect(await b.take('k')).toBeUndefined()
  })
  it('owner silent for 250 ms: claimed, and not earlier', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close()
    const asked = vi.spyOn(FakeChannel.prototype, 'postMessage')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let got: EditorDraft | undefined, done = false
    void b.take('k').then((d) => { got = d; done = true })
    while (asked.mock.calls.length === 0) await tick() // the wait starts when the question is out, not before
    await vi.advanceTimersByTimeAsync(249)
    for (let i = 0; i < 20; i++) await tick()
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    while (!done) await tick()
    expect(got?.content).toBe('new')
  })
  it('the connection closed while the question was out: the claim opens a new one', async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close()
    const asked = vi.spyOn(FakeChannel.prototype, 'postMessage')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let got: EditorDraft | undefined, failed: unknown, done = false
    void b.take('k').then((d) => { got = d; done = true }, (e: unknown) => { failed = e; done = true })
    while (asked.mock.calls.length === 0) await tick()
    await closeAllIDB()
    await vi.advanceTimersByTimeAsync(250)
    while (!done) await tick()
    expect(failed).toBeUndefined()
    expect(got?.content).toBe('new')
  })
  it('another live window does not answer for a gone owner', async () => {
    const a = open('a'), c = open('c'), b = open('b')
    await a.put(draft())
    a.close()
    expect(c).toBeDefined()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let done = false
    const p = b.take('k').then((d) => { done = true; return d })
    await vi.advanceTimersByTimeAsync(250)
    await vi.waitFor(() => expect(done).toBe(true), { timeout: 2000, interval: 1 })
    expect((await p)?.content).toBe('new')
  })
})

describe('with neither', () => {
  beforeEach(() => { vi.stubGlobal('BroadcastChannel', undefined) })
  commonSuite()
  it("never claims another window's draft", async () => {
    const a = open('a'), b = open('b')
    await a.put(draft())
    a.close()
    expect(await b.take('k')).toBeUndefined()
    expect(await rows()).toHaveLength(1)
  })
})
