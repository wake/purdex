import { StrictMode } from 'react'
import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { draftKey, readDraft, writeDraft } from './draft-memory'
import { composerOf, insertIntoPane, usePaneComposer } from './pane-composer'
import { releasePane } from './pane-release'

const KEY = draftKey('p1', 'h', 's1')
const NEXT = draftKey('p1', 'h', 's2')
const mount = (key: string | undefined = KEY) => renderHook<void, { k: string | undefined }>(({ k }) => usePaneComposer('p1', k), { initialProps: { k: key }, wrapper: StrictMode })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); releasePane('p1') })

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

  it('keeps the text for the box when the input comes without one', () => {
    insertIntoPane('p1', 'a\n\n')
    const { rerender } = renderHook<void, { k: string | undefined }>(({ k }) => usePaneComposer('p1', k), { initialProps: { k: undefined } })
    rerender({ k: KEY })
    expect(readDraft(KEY)).toBe('a\n\n')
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
  rerender({ k: undefined })
  expect(composerOf('p1')).toBeUndefined()
})

it('composerOf names the draft while the input is mounted', () => {
  const { unmount } = mount()
  expect(composerOf('p1')).toBe(KEY)
  unmount()
  expect(composerOf('p1')).toBeUndefined()
})
