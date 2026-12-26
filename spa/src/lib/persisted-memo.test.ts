import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PERSISTED_MEMO_KEEP_MS, persistedMemo } from './persisted-memo'

const isString = (v: unknown): v is string => typeof v === 'string'
const raw = (k: string) => localStorage.getItem(k)

beforeEach(() => { localStorage.clear(); vi.useRealTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear() })

describe('persistedMemo', () => {
  it('a value set is read back by a fresh memo of the same name (a restart)', () => {
    persistedMemo('a', isString).set('k', 'hello')
    expect(persistedMemo('a', isString).get('k')).toBe('hello')
  })

  it('toStored drops fields from storage but this run still gets the original', () => {
    const m = persistedMemo<{ x: number; tmp?: string }>('a', (v): v is { x: number } => typeof v === 'object' && v !== null, ({ tmp: _, ...rest }) => rest)
    m.set('k', { x: 1, tmp: 'blob:1' })
    expect(raw('a:k')).not.toContain('tmp')
    expect(m.get('k')).toEqual({ x: 1, tmp: 'blob:1' })
  })

  it('delete removes it from storage too', () => {
    const m = persistedMemo('a', isString)
    m.set('k', 'v')
    m.delete('k')
    expect(persistedMemo('a', isString).get('k')).toBeUndefined()
    expect(raw('a:k')).toBeNull()
  })

  it('keys() includes keys only storage holds, and not another prefix', () => {
    localStorage.setItem('a:only-stored', JSON.stringify({ v: 'x', at: Date.now() }))
    localStorage.setItem('a-b:other', JSON.stringify({ v: 'x', at: Date.now() }))
    const m = persistedMemo('a', isString)
    m.set('mem', 'y')
    expect(m.keys().sort()).toEqual(['mem', 'only-stored'])
  })

  it('creation sweeps broken envelopes and expired entries (whatever they hold)', () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000_000_000)
    const now = Date.now()
    localStorage.setItem('a:old', JSON.stringify({ v: 'x', at: now - PERSISTED_MEMO_KEEP_MS - 1 }))
    localStorage.setItem('a:old-bad-value', JSON.stringify({ v: 5, at: now - PERSISTED_MEMO_KEEP_MS - 1 }))
    localStorage.setItem('a:bad-json', '{nope')
    localStorage.setItem('a:no-at', JSON.stringify({ v: 'x' }))
    localStorage.setItem('a:fresh', JSON.stringify({ v: 'x', at: now - PERSISTED_MEMO_KEEP_MS + 1000 }))
    persistedMemo('a', isString)
    expect(['a:old', 'a:old-bad-value', 'a:bad-json', 'a:no-at'].map(raw)).toEqual([null, null, null, null])
    expect(raw('a:fresh')).not.toBeNull()
  })

  it('a sound, fresh envelope whose value is rejected is kept: absent to get, listed by keys, deletable', () => {
    localStorage.setItem('a:newer', JSON.stringify({ v: 5, at: Date.now() }))
    const m = persistedMemo('a', isString)
    expect(raw('a:newer')).not.toBeNull()
    expect(m.get('newer')).toBeUndefined()
    expect(m.keys()).toContain('newer')
    m.delete('newer')
    expect(raw('a:newer')).toBeNull()
  })

  it('a throwing setItem does not throw and the value stays in memory', () => {
    const m = persistedMemo('a', isString)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => m.set('k', 'v')).not.toThrow()
    expect(m.get('k')).toBe('v')
  })

  it('clear only clears its own prefix', () => {
    const a = persistedMemo('a', isString)
    persistedMemo('a-b', isString).set('k', 'keep')
    a.set('k', 'gone')
    localStorage.setItem('a:only-stored', JSON.stringify({ v: 'x', at: Date.now() }))
    a.clear()
    expect(a.get('k')).toBeUndefined()
    expect(raw('a:only-stored')).toBeNull()
    expect(raw('a-b:k')).not.toBeNull()
  })

  describe('another window (the storage event)', () => {
    const ev = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key, newValue: null, storageArea: localStorage }))

    it('a delete made elsewhere drops the cached value', () => {
      const m = persistedMemo('a', isString)
      m.set('k', 'a')
      localStorage.removeItem('a:k'); ev('a:k')
      expect(m.get('k')).toBeUndefined()
      expect(m.keys()).not.toContain('k')
    })

    it('a change made elsewhere is read on the next get', () => {
      const m = persistedMemo('a', isString)
      m.set('k', 'a')
      localStorage.setItem('a:k', JSON.stringify({ v: 'b', at: Date.now() })); ev('a:k')
      expect(m.get('k')).toBe('b')
    })

    describe('a value only memory holds (the write failed)', () => {
      const failedSet = (m: ReturnType<typeof persistedMemo<string>>) => {
        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError') })
        m.set('k', 'new')
        spy.mockRestore()
      }

      it('survives an event for its key', () => {
        const m = persistedMemo('a', isString)
        failedSet(m)
        ev('a:k')
        expect(m.get('k')).toBe('new')
      })

      it('survives a whole-storage clear event', () => {
        const m = persistedMemo('a', isString)
        failedSet(m)
        ev(null)
        expect(m.get('k')).toBe('new')
      })

      it('follows events again once a later set is stored', () => {
        const m = persistedMemo('a', isString)
        failedSet(m)
        m.set('k', 'newer')
        localStorage.setItem('a:k', JSON.stringify({ v: 'elsewhere', at: Date.now() })); ev('a:k')
        expect(m.get('k')).toBe('elsewhere')
      })
    })

    it('an event for another name does not touch the cache', () => {
      const m = persistedMemo('a', isString)
      m.set('k', 'a')
      localStorage.removeItem('a:k'); ev('a-b:k'); ev('other'); ev('b:k')
      expect(m.get('k')).toBe('a')
    })

    it('a whole-storage clear (key null) rereads storage', () => {
      const m = persistedMemo('a', isString)
      m.set('k', 'a')
      localStorage.clear(); ev(null)
      expect(m.get('k')).toBeUndefined()
    })
  })
})
