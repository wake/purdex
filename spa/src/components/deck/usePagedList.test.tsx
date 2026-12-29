import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import { forgetSidebar, openSidebarTab, readSidebar, rebindSidebar } from '../../lib/conversations/sidebar-memory'
import { usePagedList, type PagedList, type PagedPage } from './usePagedList'

const P = 'pane-paged'
const B = 'h\0s'

type Fetch = (cursor: string | undefined, signal: AbortSignal) => Promise<PagedPage<number>>

// a box of 200 px viewport whose content height and scroll position the test sets
const makeBox = (height = 1000) => {
  const box = document.createElement('div')
  const g = { height, top: 0 }
  Object.defineProperty(box, 'scrollHeight', { get: () => g.height })
  Object.defineProperty(box, 'clientHeight', { get: () => 200 })
  Object.defineProperty(box, 'scrollTop', { get: () => g.top, set: (v: number) => { g.top = v } })
  return { box, g }
}
const scrollTo = (b: ReturnType<typeof makeBox>, top: number) => { b.g.top = top; act(() => { b.box.dispatchEvent(new Event('scroll')) }) }
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

const mount = (fetchPage: Fetch, box: HTMLElement | null, listKey = '', extra: { end?: 'top'; ready?: boolean } = {}) =>
  renderHook((p: { listKey: string; binding?: string }) => usePagedList<number>({ paneKey: P, binding: p.binding ?? B, tab: 'prompts', listKey: p.listKey, box, fetchPage, ...extra }), { initialProps: { listKey } as { listKey: string; binding?: string } })
const stored = () => readSidebar(P, B).lists.prompts as PagedList<number> | undefined

beforeEach(() => { forgetSidebar(P); openSidebarTab(P, B, 'prompts') })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('usePagedList', () => {
  it('asks for the first batch on mount', async () => {
    const fetchPage = vi.fn<Fetch>(async () => ({ items: [1, 2], cursor: 'c1' }))
    const { result } = mount(fetchPage, makeBox().box)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(fetchPage.mock.calls[0][0]).toBeUndefined()
    expect(result.current).toEqual({ key: '', items: [1, 2], cursor: 'c1', done: false, first: 1, rev: expect.any(Number) })
  })

  it('asks for the next batch only within 120 px of the bottom', async () => {
    const b = makeBox(1000)
    const fetchPage = vi.fn<Fetch>(async (c) => ({ items: [c ? 2 : 1], cursor: c ? undefined : 'c1' }))
    const { result } = mount(fetchPage, b.box)
    await flush()
    scrollTo(b, 1000 - 200 - 121)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    scrollTo(b, 1000 - 200 - 120)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(fetchPage.mock.calls[1][0]).toBe('c1')
    expect(result.current?.items).toEqual([1, 2])
  })

  it('end top: asks for the next batch only within 120 px of the top, whatever is below', async () => {
    const b = makeBox(1000)
    b.g.top = 800
    const fetchPage = vi.fn<Fetch>(async (c) => ({ items: [c ? 2 : 1], cursor: c ? undefined : 'c1' }))
    mount(fetchPage, b.box, '', { end: 'top' })
    await flush()
    scrollTo(b, 121)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
    scrollTo(b, 120)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('end top: a content too short to scroll asks by itself', async () => {
    let n = 0
    const fetchPage = vi.fn<Fetch>(async () => ({ items: [++n], cursor: n < 3 ? `c${n}` : undefined }))
    mount(fetchPage, makeBox(100).box, '', { end: 'top' })
    for (let i = 0; i < 6; i++) await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
  })

  it('not ready: the first batch is asked, no later one by itself or by scrolling', async () => {
    const b = makeBox(100)
    let n = 0
    const fetchPage = vi.fn<Fetch>(async () => ({ items: [1], cursor: ++n < 5 ? 'c1' : undefined }))
    mount(fetchPage, b.box, '', { end: 'top', ready: false })
    for (let i = 0; i < 4; i++) await flush()
    scrollTo(b, 0)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('a content too short to scroll asks by itself until it is long enough or there is no cursor', async () => {
    const b = makeBox(100)
    let n = 0
    const fetchPage = vi.fn<Fetch>(async () => {
      n += 1
      if (n === 3) b.g.height = 1000
      return { items: [n], cursor: `c${n}` }
    })
    const { result } = mount(fetchPage, b.box)
    for (let i = 0; i < 6; i++) await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(result.current?.items).toEqual([1, 2, 3])
  })

  it('an answer with no cursor is the end: the bottom asks nothing more', async () => {
    const b = makeBox(100)
    const fetchPage = vi.fn<Fetch>(async () => ({ items: [1] }))
    const { result } = mount(fetchPage, b.box)
    await flush()
    expect(result.current?.done).toBe(true)
    scrollTo(b, 1000)
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('409 cursor_stale empties the list and starts over', async () => {
    const b = makeBox(1000)
    const calls: (string | undefined)[] = []
    let stale = true
    const fetchPage: Fetch = async (c) => {
      calls.push(c)
      if (c === 'old' && stale) { stale = false; throw new ConversationApiError(409, 'cursor_stale') }
      return calls.length === 1 ? { items: [1], cursor: 'old' } : { items: [9] }
    }
    const { result } = mount(fetchPage, b.box)
    await flush()
    scrollTo(b, 800)
    for (let i = 0; i < 4; i++) await flush()
    expect(calls).toEqual([undefined, 'old', undefined])
    expect(result.current?.items).toEqual([9])
  })

  it('the first batch sets `first` and a new `rev`, later batches keep both, and a list read again has another `rev`', async () => {
    const b = makeBox(1000)
    let stale = true
    const fetchPage: Fetch = async (c) => {
      if (c === 'c2' && stale) { stale = false; throw new ConversationApiError(409, 'cursor_stale') }
      if (c === 'c1' && stale) b.g.height = 2000 // the second batch leaves the bottom far away: nothing more is asked by itself
      return c === 'c1' ? { items: [3], cursor: 'c2' } : c ? { items: [4] } : { items: [1, 2], cursor: 'c1' }
    }
    const { result } = mount(fetchPage, b.box)
    await flush()
    const { rev } = result.current!
    expect(result.current).toMatchObject({ items: [1, 2], first: 1, rev: expect.any(Number) })
    scrollTo(b, 800)
    await flush()
    expect(result.current).toMatchObject({ items: [1, 2, 3], first: 1, rev })
    scrollTo(b, 1800)
    for (let i = 0; i < 6; i++) await flush()
    expect(result.current).toMatchObject({ items: [1, 2, 3, 4], first: 1, done: true })
    expect(result.current!.rev).not.toBe(rev)
  })

  it('unmount aborts; mounting again goes on from the remembered cursor without asking the loaded rows again', async () => {
    const b = makeBox(1000)
    const signals: AbortSignal[] = []
    const calls: (string | undefined)[] = []
    let hang = false
    const fetchPage: Fetch = (c, signal) => {
      calls.push(c); signals.push(signal)
      if (hang) return new Promise(() => {})
      return Promise.resolve(c ? { items: [2] } : { items: [1], cursor: 'c1' })
    }
    const first = mount(fetchPage, b.box)
    await flush()
    hang = true
    scrollTo(b, 800)
    first.unmount()
    expect(signals[1].aborted).toBe(true)
    hang = false
    b.g.top = 800
    const again = mount(fetchPage, b.box)
    await flush()
    expect(calls).toEqual([undefined, 'c1', 'c1'])
    expect(again.result.current?.items).toEqual([1, 2])
  })

  it('a new listKey drops the old results, aborts the request, and a late old answer is not written', async () => {
    const b = makeBox(1000)
    const signals: AbortSignal[] = []
    let release!: (p: PagedPage<number>) => void
    const fetchPage: Fetch = (_c, signal) => {
      signals.push(signal)
      return signals.length === 1 ? new Promise((r) => { release = r }) : Promise.resolve({ items: [7] })
    }
    const view = mount(fetchPage, b.box, 'a')
    view.rerender({ listKey: 'b' })
    await flush()
    expect(signals[0].aborted).toBe(true)
    await act(async () => { release({ items: [1] }) })
    expect(stored()).toEqual({ key: 'b', items: [7], cursor: null, done: true, first: 7, rev: expect.any(Number) })
    expect(view.result.current?.items).toEqual([7])
  })

  it('going back to an earlier listKey reads it again: the old rows were dropped on the change', async () => {
    const b = makeBox(1000)
    let calls = 0
    const fetchPage = vi.fn<Fetch>(() => (++calls === 2 ? new Promise(() => {}) : Promise.resolve({ items: [calls] })))
    const view = mount(fetchPage, b.box, 'a')
    await flush()
    expect(stored()).toEqual({ key: 'a', items: [1], cursor: null, done: true, first: 1, rev: expect.any(Number) })
    view.rerender({ listKey: 'b' })
    await flush()
    view.rerender({ listKey: 'a' })
    await flush()
    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(fetchPage.mock.calls[2][0]).toBeUndefined()
    expect(view.result.current?.items).toEqual([3])
  })

  it('503 busy asks the same batch again on the same back-off', async () => {
    vi.useFakeTimers()
    const calls: (string | undefined)[] = []
    const fetchPage: Fetch = async (c) => { calls.push(c); throw new ConversationApiError(503, 'busy') }
    mount(fetchPage, makeBox().box)
    await flush()
    expect(calls).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(calls).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(calls).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(22_000) })
    expect(calls).toEqual(Array(6).fill(undefined))
  })

  it.each([
    ['an API error', () => new ConversationApiError(500, 'read_failed')],
    ['a plain Error', () => new TypeError('network')],
  ])('%s asks the same batch again after 1 s and writes the answer', async (_name, fail) => {
    vi.useFakeTimers()
    const b = makeBox(1000)
    const calls: (string | undefined)[] = []
    const fetchPage: Fetch = async (c) => {
      calls.push(c)
      if (calls.length === 2) throw fail()
      return c ? { items: [2] } : { items: [1], cursor: 'c1' }
    }
    const { result } = mount(fetchPage, b.box)
    await flush()
    scrollTo(b, 800)
    await flush()
    expect(calls).toEqual([undefined, 'c1'])
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(calls).toEqual([undefined, 'c1', 'c1'])
    expect(result.current?.items).toEqual([1, 2])
  })

  it('keeps failing: waits 1 s, 2 s, 4 s, then 8 s each time, and does not give up while the tab is open', async () => {
    vi.useFakeTimers()
    let calls = 0
    const fetchPage: Fetch = async () => { calls += 1; throw new Error('down') }
    mount(fetchPage, makeBox().box)
    await flush()
    for (const [wait, n] of [[1000, 2], [2000, 3], [4000, 4], [8000, 5], [8000, 6], [8000, 7]]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(wait - 1) })
      expect(calls).toBe(n - 1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(calls).toBe(n)
    }
  })

  it('400 bad_cursor empties the list and starts over, as cursor_stale does', async () => {
    const b = makeBox(1000)
    const calls: (string | undefined)[] = []
    const fetchPage: Fetch = async (c) => {
      calls.push(c)
      if (c === 'old') throw new ConversationApiError(400, 'bad_cursor')
      return calls.length === 1 ? { items: [1], cursor: 'old' } : { items: [9] }
    }
    const { result } = mount(fetchPage, b.box)
    await flush()
    scrollTo(b, 800)
    for (let i = 0; i < 4; i++) await flush()
    expect(calls).toEqual([undefined, 'old', undefined])
    expect(result.current?.items).toEqual([9])
  })

  // a request that never answers, from a transport that ignores its signal
  const hanging = () => {
    const calls: { cursor: string | undefined; signal: AbortSignal; answer: (p: PagedPage<number>) => void }[] = []
    const fetchPage: Fetch = (cursor, signal) => new Promise((answer) => { calls.push({ cursor, signal, answer }) })
    return { calls, fetchPage }
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  it('a request with no answer in 15 s is aborted and the same batch is asked again 1 s later', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = hanging()
    mount(fetchPage, makeBox().box)
    await flush()
    await advance(14_999)
    expect(calls[0].signal.aborted).toBe(false)
    await advance(1)
    expect(calls[0].signal.aborted).toBe(true)
    await advance(999)
    expect(calls).toHaveLength(1)
    await advance(1)
    expect(calls.map((c) => c.cursor)).toEqual([undefined, undefined])
    expect(calls[1].signal.aborted).toBe(false)
  })

  it('unmounting before the deadline: nothing more is asked and no timer is left', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = hanging()
    const view = mount(fetchPage, makeBox().box)
    await flush()
    await advance(10_000)
    view.unmount()
    expect(calls[0].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await advance(60_000)
    expect(calls).toHaveLength(1)
  })

  it('an answer that arrives after its deadline is not written', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = hanging()
    mount(fetchPage, makeBox().box)
    await flush()
    await advance(16_000)
    expect(calls).toHaveLength(2)
    await act(async () => { calls[0].answer({ items: [1] }) })
    expect(stored()).toBeUndefined()
    await act(async () => { calls[1].answer({ items: [2] }) })
    expect(stored()?.items).toEqual([2])
  })

  it('an answered request leaves no deadline behind', async () => {
    vi.useFakeTimers()
    const fetchPage = vi.fn<Fetch>(async () => ({ items: [1], cursor: 'c1' }))
    mount(fetchPage, makeBox().box)
    await flush()
    expect(vi.getTimerCount()).toBe(0)
    await advance(20_000)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  // The first batch always answers `c1`; a batch with a cursor is refused (409) unless `taken` says otherwise. Past 40 requests nothing
  // answers, so that a list read again without a pause fails the count instead of hanging the test.
  const refusing = (...taken: boolean[]) => {
    const calls: (string | undefined)[] = []
    const fetchPage: Fetch = async (c) => {
      calls.push(c)
      if (calls.length > 40) return new Promise(() => {})
      if (c && !taken.shift()) throw new ConversationApiError(409, 'cursor_stale')
      return { items: [calls.length], cursor: c ? 'c2' : 'c1' }
    }
    return { calls, fetchPage }
  }
  const settle = async () => { for (let i = 0; i < 8; i++) await flush() }

  it('a cursor refused again and again is read again at once, then after 1 s, 2 s, 4 s and 8 s: 10 requests in the first 10 s', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = refusing()
    mount(fetchPage, makeBox(100).box)
    await settle()
    expect(calls).toEqual([undefined, 'c1', undefined, 'c1'])
    for (const [ms, n] of [[999, 4], [1, 6], [2000, 8], [4000, 10], [3000, 10], [5000, 12]]) {
      await advance(ms)
      await settle()
      expect(calls).toHaveLength(n)
    }
  })

  it('a batch with a cursor that is taken ends the run: the next refusal is read again at once', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = refusing(false, false, true)
    mount(fetchPage, makeBox(100).box)
    await settle()
    await advance(1000)
    await settle()
    expect(calls).toEqual([undefined, 'c1', undefined, 'c1', undefined, 'c1', 'c2', undefined, 'c1'])
  })

  it('another conversation in the same instance starts the count again: its first refusal is read again at once', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = refusing()
    const view = mount(fetchPage, makeBox(100).box)
    await settle()
    expect(calls).toHaveLength(4) // refused twice: the second one is waiting
    act(() => rebindSidebar(P, 'h\0s2'))
    view.rerender({ listKey: '', binding: 'h\0s2' })
    await settle()
    expect(calls.slice(4)).toEqual([undefined, 'c1', undefined, 'c1'])
  })

  it('unmounting while a refused list waits: nothing is asked and the list is not emptied', async () => {
    vi.useFakeTimers()
    const { calls, fetchPage } = refusing()
    const view = mount(fetchPage, makeBox(100).box)
    await settle()
    const before = stored()
    expect(before?.items).toHaveLength(1)
    view.unmount()
    await advance(10_000)
    expect(calls).toHaveLength(4)
    expect(stored()).toBe(before)
  })

  it('unmounting while a retry waits: the timer asks nothing', async () => {
    vi.useFakeTimers()
    let calls = 0
    const fetchPage: Fetch = async () => { calls += 1; throw new Error('down') }
    const view = mount(fetchPage, makeBox().box)
    await flush()
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(calls).toBe(1)
  })
})
