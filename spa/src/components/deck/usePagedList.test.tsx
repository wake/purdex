import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import { forgetSidebar, openSidebarTab, readSidebar } from '../../lib/conversations/sidebar-memory'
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

const mount = (fetchPage: Fetch, box: HTMLElement | null, listKey = '') =>
  renderHook((p: { listKey: string }) => usePagedList<number>({ paneKey: P, binding: B, tab: 'prompts', listKey: p.listKey, box, fetchPage }), { initialProps: { listKey } })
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
    expect(result.current).toEqual({ key: '', items: [1, 2], cursor: 'c1', done: false })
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
    expect(stored()).toEqual({ key: 'b', items: [7], cursor: null, done: true })
    expect(view.result.current?.items).toEqual([7])
  })

  it('503 busy asks the same batch again after 1 s, at most 3 times', async () => {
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
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(calls).toEqual([undefined, undefined, undefined, undefined])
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

  it('keeps failing: waits 1 s, 2 s, 4 s, then stops until the reader scrolls to the bottom again', async () => {
    vi.useFakeTimers()
    const b = makeBox(1000)
    let calls = 0
    const fetchPage: Fetch = async () => { calls += 1; throw new Error('down') }
    mount(fetchPage, b.box)
    await flush()
    for (const [wait, n] of [[1000, 2], [2000, 3], [4000, 4]]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(wait - 1) })
      expect(calls).toBe(n - 1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(calls).toBe(n)
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(calls).toBe(4)
    scrollTo(b, 800)
    await flush()
    expect(calls).toBe(5)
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
