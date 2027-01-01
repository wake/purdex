import { StrictMode } from 'react'
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { draftKey, readDraft, writeDraft } from './draft-memory'
import { composerOf, hasNoComposer, insertIntoPane, useNoPaneComposer, usePaneComposer } from './pane-composer'
import { releasePane } from './pane-release'

const KEY = draftKey('p1', 'h', 's1')
const NEXT = draftKey('p1', 'h', 's2')
const mount = (key: string | null | undefined = KEY) => renderHook<void, { k: string | null | undefined }>(({ k }) => usePaneComposer('p1', k), { initialProps: { k: key }, wrapper: StrictMode })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers(); releasePane('p1') })

describe('insertIntoPane', () => {
  it('puts the text before what is typed in the input that is there', () => {
    writeDraft(KEY, 'typed')
    mount()
    insertIntoPane('p1', 'picked\n\n')
    expect(readDraft(KEY)).toBe('picked\n\ntyped')
  })

  it('waits for an input that is not there, and writes once, in the order given', () => {
    insertIntoPane('p1', 'one\n\n')
    insertIntoPane('p1', 'two\n\n')
    expect(readDraft(KEY)).toBeUndefined()
    mount()
    expect(readDraft(KEY)).toBe('two\n\none\n\n')
  })

  it('writes into the draft the input has when it comes, and the one it has after /clear', () => {
    insertIntoPane('p1', 'a\n\n')
    const { rerender } = mount(NEXT)
    expect([readDraft(KEY), readDraft(NEXT)]).toEqual([undefined, 'a\n\n'])
    rerender({ k: KEY })
    insertIntoPane('p1', 'b\n\n')
    expect(readDraft(KEY)).toBe('b\n\n')
  })

  it('says at once that the text is lost when the input has no box to type in', () => {
    const { rerender } = mount()
    rerender({ k: null })
    const lost = vi.fn()
    insertIntoPane('p1', 'a\n\n', undefined, lost)
    expect([lost.mock.calls.length, hasNoComposer('p1')]).toEqual([1, true])
    rerender({ k: KEY })
    expect([readDraft(KEY), hasNoComposer('p1'), lost.mock.calls.length]).toEqual([undefined, false, 1])
  })

  it('drops the text when the input that comes is not the one it was meant for', () => {
    let meant = true
    insertIntoPane('p1', 'a\n\n', () => meant)
    meant = false
    mount(NEXT)
    expect(readDraft(NEXT)).toBeUndefined()
  })

  it('drops the text when no input came in 30 seconds', () => {
    insertIntoPane('p1', 'late')
    vi.advanceTimersByTime(30_000)
    mount()
    expect(readDraft(KEY)).toBeUndefined()
  })

  it('drops the text of a pane that is gone', () => {
    insertIntoPane('p1', 'gone')
    releasePane('p1')
    mount()
    expect(readDraft(KEY)).toBeUndefined()
  })
})

it('there is no composer while the input has no box to type in', () => {
  const { rerender } = mount()
  rerender({ k: null })
  expect(composerOf('p1')).toBeUndefined()
})

it('composerOf names the draft while the input is mounted', () => {
  const { unmount } = mount()
  expect(composerOf('p1')).toBe(KEY)
  unmount()
  expect(composerOf('p1')).toBeUndefined()
})

describe('the text that was not put in', () => {
  const wait = (stillMeant = () => true) => { const lost = vi.fn(); insertIntoPane('p1', 'a\n\n', stillMeant, lost); return lost }

  it('is said to be lost once, when the pane turns out to have no input', () => {
    const lost = wait()
    expect(lost).not.toHaveBeenCalled()
    renderHook(() => usePaneComposer('p1', null))
    vi.advanceTimersByTime(60_000)
    releasePane('p1')
    expect(lost).toHaveBeenCalledOnce()
  })

  it('is said to be lost when the input that comes is for another conversation', () => {
    const lost = wait(() => false)
    mount()
    vi.advanceTimersByTime(60_000)
    expect(lost).toHaveBeenCalledOnce()
  })

  it('is said to be lost after 30 seconds, with no input ever coming', () => {
    const lost = wait()
    vi.advanceTimersByTime(29_999)
    expect(lost).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(lost).toHaveBeenCalledOnce()
    mount()
    expect([readDraft(KEY), lost.mock.calls.length]).toEqual([undefined, 1])
  })

  it('is said to be lost when the pane is released', () => {
    const lost = wait()
    releasePane('p1')
    expect(lost).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(60_000)
    expect(lost).toHaveBeenCalledOnce()
  })

  it('is not said to be lost once it is in', () => {
    const lost = wait()
    const { unmount } = mount()
    vi.advanceTimersByTime(60_000)
    expect(readDraft(KEY)).toBe('a\n\n')
    unmount()
    releasePane('p1')
    vi.runAllTimers()
    expect(lost).not.toHaveBeenCalled()
  })

  it('the last registration stands when a pane swaps between none and an input in one commit', () => {
    const { rerender } = renderHook<void, { none: boolean }>(({ none }) => {
      useNoPaneComposer('p1', none)
      usePaneComposer('p2', none ? KEY : null)
      usePaneComposer('p1', none ? null : KEY)
    }, { initialProps: { none: true }, wrapper: StrictMode })
    // usePaneComposer(p1, null) also says none; the swap must still end on what is there now
    expect(hasNoComposer('p1')).toBe(true)
    rerender({ none: false })
    expect([composerOf('p1'), hasNoComposer('p1')]).toEqual([KEY, false])
    rerender({ none: true })
    expect([composerOf('p1'), hasNoComposer('p1')]).toEqual([undefined, true])
    releasePane('p2')
  })

  it('a pane that says it has none, then stops saying it, is unknown again', () => {
    const { rerender } = renderHook<void, { none: boolean }>(({ none }) => useNoPaneComposer('p1', none), { initialProps: { none: true }, wrapper: StrictMode })
    expect(hasNoComposer('p1')).toBe(true)
    rerender({ none: false })
    expect(hasNoComposer('p1')).toBe(false)
  })
})

describe('what is not certain yet, and what overlaps', () => {
  it('an input that may still go away takes nothing: the text waits for what it turns out to be', () => {
    const lost = vi.fn()
    const { rerender } = renderHook<void, { k: string | null | undefined }>(({ k }) => usePaneComposer('p1', k), { initialProps: { k: undefined } })
    insertIntoPane('p1', 'a\n\n', undefined, lost)
    expect([composerOf('p1'), hasNoComposer('p1'), readDraft(KEY), lost.mock.calls.length]).toEqual([undefined, false, undefined, 0])
    rerender({ k: KEY })
    expect([readDraft(KEY), lost.mock.calls.length]).toEqual(['a\n\n', 0])
  })

  it('two that say there is none: one of them leaving changes nothing', () => {
    const one = renderHook(() => useNoPaneComposer('p1', true))
    const two = renderHook(() => useNoPaneComposer('p1', true))
    two.unmount()
    expect(hasNoComposer('p1')).toBe(true)
    one.unmount()
    expect(hasNoComposer('p1')).toBe(false)
  })

  it('text whose 30 seconds are over is lost, also when the timer has not fired yet (the Mac slept)', () => {
    const lost = vi.fn()
    insertIntoPane('p1', 'late', undefined, lost)
    vi.setSystemTime(Date.now() + 31_000)
    mount()
    expect([readDraft(KEY), lost.mock.calls.length]).toEqual([undefined, 1])
  })
})
