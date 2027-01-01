import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { requestJump, readJump, clearJump, forgetJumpsOfPane, lastJumpSeq, useJumpState, wantEnd, takeEnd } from './jump-memory'

const A = 'p1\0s1'
const B = 'p1\0s2'

beforeEach(() => { forgetJumpsOfPane('p1') })

describe('jump-memory', () => {
  it('a request can be read, and every request gets a larger seq', () => {
    const s1 = requestJump(A, { unitId: 'u:1', turnIndex: 3 })
    expect(readJump(A)).toEqual({ seq: s1, unitId: 'u:1', turnIndex: 3 })
    const s2 = requestJump(A, { unitId: 'u:2', turnIndex: 4 })
    expect(s2).toBeGreaterThan(s1)
    expect(readJump(A)?.unitId).toBe('u:2')
  })

  it('clearJump clears only the request of that seq', () => {
    const old = requestJump(A, { unitId: 'u:1', turnIndex: 1 })
    const next = requestJump(A, { unitId: 'u:2', turnIndex: 2 })
    clearJump(A, old)
    expect(readJump(A)?.seq).toBe(next)
    clearJump(A, next)
    expect(readJump(A)).toBeNull()
  })

  it('lastJumpSeq stays after the request is done, so a later reader can tell one was made', () => {
    expect(lastJumpSeq(A)).toBe(0)
    const s = requestJump(A, { unitId: 'u:1', turnIndex: 1 })
    clearJump(A, s)
    expect(lastJumpSeq(A)).toBe(s)
    forgetJumpsOfPane('p1')
    expect(lastJumpSeq(A)).toBe(0)
  })

  it('keys do not affect each other', () => {
    requestJump(A, { unitId: 'u:1', turnIndex: 1 })
    expect(readJump(B)).toBeNull()
    const sb = requestJump(B, { unitId: 'u:9', turnIndex: 9 })
    clearJump(A, readJump(A)!.seq)
    expect(readJump(B)?.seq).toBe(sb)
  })

  it('forgetJumpsOfPane drops the pane, sparing what keep says', () => {
    requestJump(A, { unitId: 'u:1', turnIndex: 1 })
    requestJump(B, { unitId: 'u:2', turnIndex: 2 })
    forgetJumpsOfPane('p1', (k) => k === B)
    expect(readJump(A)).toBeNull()
    expect(readJump(B)).not.toBeNull()
  })

  it('an intent to reach the end is taken once', () => {
    expect(takeEnd(A)).toBe(false)
    wantEnd(A)
    expect(takeEnd(B)).toBe(false)
    expect(takeEnd(A)).toBe(true)
    expect(takeEnd(A)).toBe(false)
  })

  it('a jump asked for after the intent voids it, one asked before does not', () => {
    requestJump(A, { unitId: 'u:1', turnIndex: 1 })
    wantEnd(A)
    expect(takeEnd(A)).toBe(true)
    wantEnd(A)
    requestJump(A, { unitId: 'u:2', turnIndex: 2 })
    expect(takeEnd(A)).toBe(false)
  })

  it('forgetJumpsOfPane drops an intent too, with or without a jump', () => {
    wantEnd(A)
    wantEnd(B)
    forgetJumpsOfPane('p1', (k) => k === B)
    expect(takeEnd(A)).toBe(false)
    expect(takeEnd(B)).toBe(true)
  })

  it('useJumpState follows requests and clears', () => {
    const { result } = renderHook(() => useJumpState(A))
    expect(result.current).toBeNull()
    let seq = 0
    act(() => { seq = requestJump(A, { unitId: 'u:1', turnIndex: 1 }) })
    expect(result.current?.unitId).toBe('u:1')
    act(() => clearJump(A, seq))
    expect(result.current).toBeNull()
  })
})
