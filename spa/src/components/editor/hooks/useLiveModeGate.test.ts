import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const assess = vi.hoisted(() => vi.fn(() => ({ safe: true, blockers: [] as string[] })))
vi.mock('../../../lib/markdown/round-trip-safety', () => ({ assessMarkdownRoundTrip: assess }))

import { useLiveModeGate } from './useLiveModeGate'

const t = (key: string, p?: Record<string, string>) => (p?.reasons ? `${key}:${p.reasons}` : key)
const MAX = 600 * 1024

describe('useLiveModeGate size limit', () => {
  beforeEach(() => assess.mockClear())

  it('allows exactly 600 KB of bytes', () => {
    const { result } = renderHook(() => useLiveModeGate('a'.repeat(MAX), true, t))
    expect(result.current.forcesRaw).toBe(false)
    expect(assess).toHaveBeenCalled()
  })

  it('blocks one byte over without lexing', () => {
    const { result } = renderHook(() => useLiveModeGate('a'.repeat(MAX + 1), true, t))
    expect(result.current.forcesRaw).toBe(true)
    expect(result.current.reason).toContain('editor.live_mode.blocker.too-large')
    expect(assess).not.toHaveBeenCalled()
  })

  it('does not block 200k CJK chars (600,000 bytes < 600 KiB)', () => {
    const { result } = renderHook(() => useLiveModeGate('繁'.repeat(200_000), true, t))
    expect(result.current.forcesRaw).toBe(false)
  })

  it('counts bytes, not characters (205k CJK chars = 615,000 bytes)', () => {
    const { result } = renderHook(() => useLiveModeGate('繁'.repeat(205_000), true, t))
    expect(result.current.forcesRaw).toBe(true)
    expect(assess).not.toHaveBeenCalled()
  })

  it('counts the 3-byte UTF-8 BOM that is stripped from the text and rewritten on save', () => {
    const fit = renderHook(() => useLiveModeGate('a'.repeat(614_397), true, t, 'utf8-bom'))
    expect(fit.result.current.forcesRaw).toBe(false)
    const over = renderHook(() => useLiveModeGate('a'.repeat(614_398), true, t, 'utf8-bom'))
    expect(over.result.current.forcesRaw).toBe(true)
    const plain = renderHook(() => useLiveModeGate('a'.repeat(614_398), true, t, 'utf8'))
    expect(plain.result.current.forcesRaw).toBe(false)
  })
})
