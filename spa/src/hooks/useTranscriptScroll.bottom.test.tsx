import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useTranscriptScroll } from './useTranscriptScroll'

// A fake scrolling box: geometry is ours, scrollTo lands instantly (clamped).
function fakeBox() {
  const s = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 }
  const el = document.createElement('div')
  Object.defineProperty(el, 'scrollHeight', { get: () => s.scrollHeight })
  Object.defineProperty(el, 'clientHeight', { get: () => s.clientHeight })
  Object.defineProperty(el, 'scrollTop', { get: () => s.scrollTop, set: (v: number) => { s.scrollTop = v } })
  el.scrollTo = ((o: ScrollToOptions) => { s.scrollTop = Math.min(o.top ?? 0, s.scrollHeight - s.clientHeight) }) as typeof el.scrollTo
  return { el, s }
}

function setup() {
  const { el, s } = fakeBox()
  const hook = renderHook(() => useTranscriptScroll(undefined, false))
  act(() => { hook.result.current.attach(el) })
  act(() => { hook.result.current.follow() })
  const scrollTo = (top: number) => act(() => {
    s.scrollTop = top
    hook.result.current.onScroll({} as never)
  })
  return { hook, s, scrollTo }
}

describe('useTranscriptScroll atBottom / toBottom', () => {
  it('is at the bottom after the first follow', () => {
    const { hook, s } = setup()
    expect(s.scrollTop).toBe(600)
    expect(hook.result.current.atBottom).toBe(true)
  })

  it('flips to false when scrolled more than 24px up, and back within 24px', () => {
    const { hook, scrollTo } = setup()
    scrollTo(300)
    expect(hook.result.current.atBottom).toBe(false)
    scrollTo(590)
    expect(hook.result.current.atBottom).toBe(true)
  })

  it('is false after release()', () => {
    const { hook } = setup()
    act(() => { hook.result.current.release() })
    expect(hook.result.current.atBottom).toBe(false)
  })

  it('toBottom scrolls to the end and resumes following growth', () => {
    const { hook, s, scrollTo } = setup()
    scrollTo(100)
    expect(hook.result.current.atBottom).toBe(false)
    act(() => { hook.result.current.toBottom() })
    expect(s.scrollTop).toBe(600)
    expect(hook.result.current.atBottom).toBe(true)
    s.scrollHeight = 1400
    act(() => { hook.result.current.follow() })
    expect(s.scrollTop).toBe(1000)
  })
})
