import { describe, it, expect, vi, beforeEach } from 'vitest'
import { requestReveal, takeReveal, peekReveal, subscribeReveal, clearAllReveals } from './editor-reveal'
import { releasePane } from './conversations/pane-release'

describe('editor-reveal', () => {
  beforeEach(() => clearAllReveals())

  it('request then take returns the position once', () => {
    requestReveal('p1', { line: 40, column: 3 })
    expect(peekReveal('p1')).toEqual({ line: 40, column: 3 })
    expect(takeReveal('p1')).toEqual({ line: 40, column: 3 })
    expect(takeReveal('p1')).toBeUndefined()
    expect(peekReveal('p1')).toBeUndefined()
  })

  it('is keyed by pane id', () => {
    requestReveal('p1', { line: 1, column: 1 })
    expect(takeReveal('p2')).toBeUndefined()
    expect(peekReveal('p1')).toBeDefined()
  })

  it('notifies subscribers on request and take', () => {
    const l = vi.fn()
    const off = subscribeReveal(l)
    requestReveal('p1', { line: 2, column: 1 })
    expect(l).toHaveBeenCalledTimes(1)
    takeReveal('p1')
    expect(l).toHaveBeenCalledTimes(2)
    off()
    requestReveal('p1', { line: 3, column: 1 })
    expect(l).toHaveBeenCalledTimes(2)
  })

  it('releasePane drops a pending reveal', () => {
    requestReveal('p1', { line: 2, column: 1 })
    releasePane('p1')
    expect(peekReveal('p1')).toBeUndefined()
  })
})
