import { afterEach, describe, expect, it, vi } from 'vitest'
import { withTimeout } from './with-timeout'

afterEach(() => vi.useRealTimers())

describe('withTimeout', () => {
  it('rejects with the timeout code when the time is up, even if the work ignores the signal, and aborts the signal', async () => {
    vi.useFakeTimers()
    let seen: AbortSignal | undefined
    const result = withTimeout(1000, (signal) => { seen = signal; return new Promise<never>(() => {}) })
    const assertion = expect(result).rejects.toMatchObject({ fsCode: 'timeout' })
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
    expect(seen?.aborted).toBe(true)
  })

  it('clears its timer whether the work succeeds or fails', async () => {
    vi.useFakeTimers()
    await expect(withTimeout(1000, async () => 'ok')).resolves.toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
    await expect(withTimeout(1000, async () => { throw new Error('x') })).rejects.toThrow('x')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores an answer that arrives after the time is up', async () => {
    vi.useFakeTimers()
    let answer!: (v: string) => void
    const result = withTimeout(1000, () => new Promise<string>((r) => { answer = r }))
    const assertion = expect(result).rejects.toMatchObject({ fsCode: 'timeout' })
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
    answer('late')
  })
})
