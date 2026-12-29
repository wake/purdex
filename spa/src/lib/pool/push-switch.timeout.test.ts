// #4344: a host that is connected but never answers holds up neither the hosts after it nor its own next write. Only fetch and the clock are fake; the fetch ignores its
// signal, so an answer can still come after the wait is over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHostStore } from '../../stores/useHostStore'
import { clearPushQueue, pendingPush, PUSH_TIMEOUT_MS, readPush, writePushAll, type PushHost } from './push-switch'

const SLOW = '192.0.2.1'
const GOOD = '192.0.2.2'
const TOKEN = 'secret-token'
type Kind = 'info' | 'read' | 'write'

let push: Record<string, boolean>
let revision: Record<string, number>
let puts: string[]
/** The requests of SLOW that are not answered until `answerLate`. */
let hangs: (kind: Kind) => boolean
let held: Array<{ signal: AbortSignal | null | undefined; answer: () => void }>

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const target = (id: string): PushHost => ({ hostConfigId: id, alias: id, connected: true, on: false, revision: null, error: null })
const setSlow = (status: 'connected' | 'disconnected') => useHostStore.setState((s) => ({ runtime: { ...s.runtime, slow: { status } } }))
const answerLate = async () => { hangs = () => false; for (const h of held.splice(0)) h.answer(); await vi.advanceTimersByTimeAsync(0) }

beforeEach(() => {
  vi.useFakeTimers()
  clearPushQueue()
  push = { [SLOW]: false, [GOOD]: false }
  revision = { [SLOW]: 3, [GOOD]: 5 }
  puts = []
  held = []
  hangs = () => false
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { hostname: ip, pathname } = new URL(input)
    const kind: Kind = pathname === '/api/info' ? 'info' : init?.method === 'PUT' ? 'write' : 'read'
    const answer = () => {
      if (kind === 'info') return json({ host_id: `daemon-${ip}` })
      if (kind === 'read') return json({ wwdAlerts: { items: { push: push[ip] }, revision: revision[ip] } })
      const { items, baseRevision } = JSON.parse(String(init?.body)) as { items: { push: boolean }; baseRevision: number }
      if (baseRevision !== revision[ip]) return json({ items: { push: push[ip] }, revision: revision[ip] }, 409)
      push[ip] = items.push
      revision[ip] += 1
      return json({ items, revision: revision[ip] })
    }
    if (kind === 'write') puts.push(ip)
    if (ip !== SLOW || !hangs(kind)) return answer()
    return new Promise<Response>((resolve) => { held.push({ signal: init?.signal, answer: () => resolve(answer()) }) })
  }))
  const host = (id: string, ip: string, order: number) => ({ id, name: id, ip, port: 7860, token: TOKEN, order, daemonId: `daemon-${ip}` })
  useHostStore.setState({
    hosts: { slow: host('slow', SLOW, 0), good: host('good', GOOD, 1) }, hostOrder: ['slow', 'good'], activeHostId: 'good',
    runtime: { slow: { status: 'connected' }, good: { status: 'connected' } },
  })
})
afterEach(() => {
  clearPushQueue()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('a press while one host does not answer', () => {
  it.each<Kind>(['info', 'read', 'write'])('its %s request ends at the limit: that host fails and the next one is written', async (kind) => {
    hangs = (k) => k === kind
    const done = vi.fn()
    void writePushAll(true, [target('slow'), target('good')]).then(done)
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS - 1)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledTimes(1)
    const [slow, good] = done.mock.calls[0][0]
    expect(slow).toMatchObject({ hostConfigId: 'slow', ok: false })
    expect(slow.queued).toBeUndefined()
    expect(slow.error).toBeTruthy()
    for (const secret of [SLOW, '7860', TOKEN]) expect(slow.error).not.toContain(secret)
    expect(good).toEqual({ hostConfigId: 'good', ok: true })
    expect(push[GOOD]).toBe(true)
    expect(pendingPush()).toEqual([])
    expect(held.map((h) => h.signal?.aborted)).toEqual([true])
  })

  it('the write sent again after a 409 ends at the limit too', async () => {
    hangs = (k) => {
      if (k === 'write' && puts.length === 1) revision[SLOW] += 1 // someone else wrote meanwhile
      return k === 'write' && puts.length === 2
    }
    const done = vi.fn()
    void writePushAll(true, [target('slow'), target('good')]).then(done)
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS)
    expect(done.mock.calls[0]?.[0].map((r: { ok: boolean }) => r.ok)).toEqual([false, true])
    expect(held.map((h) => h.signal?.aborted)).toEqual([true])
  })

  it('an answer whose body never ends is over at the limit too', async () => {
    const realFetch = vi.mocked(fetch).getMockImplementation()!
    let signal: AbortSignal | null | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method !== 'PUT' || new URL(String(input)).hostname !== SLOW) return realFetch(input, init)
      puts.push(SLOW)
      signal = init.signal
      return new Response(new ReadableStream(), { status: 409 })
    })
    const done = vi.fn()
    void writePushAll(true, [target('slow'), target('good')]).then(done)
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS)
    expect(done.mock.calls[0]?.[0].map((r: { ok: boolean }) => r.ok)).toEqual([false, true])
    expect(signal?.aborted).toBe(true)
    expect(puts).toEqual([SLOW, GOOD])
  })

  it.each<Kind>(['info', 'read'])('a %s answer that comes after the limit writes nothing', async (kind) => {
    hangs = (k) => k === kind
    void writePushAll(true, [target('slow')])
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS)
    await answerLate()
    expect(puts).toEqual([])
    expect(pendingPush()).toEqual([])
  })
})

describe('a queued write whose host connects but does not answer', () => {
  it('stays queued, a late answer does not take it out, and the next connection writes it', async () => {
    setSlow('disconnected')
    await writePushAll(true, [target('slow')])
    hangs = (k) => k === 'write'
    setSlow('connected')
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS)
    expect(puts).toEqual([SLOW])
    await answerLate()
    expect(pendingPush()).toEqual(['slow'])
    setSlow('disconnected')
    setSlow('connected')
    await vi.advanceTimersByTimeAsync(0)
    expect(puts).toEqual([SLOW, SLOW])
    expect(pendingPush()).toEqual([])
  })
})

describe('reading the switch', () => {
  it('a host that does not answer reads as not known, and the others are shown', async () => {
    hangs = (k) => k === 'read'
    const done = vi.fn()
    void readPush([target('slow'), target('good')]).then(done)
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS)
    expect(done).toHaveBeenCalledTimes(1)
    const [slow, good] = done.mock.calls[0][0]
    expect(slow).toMatchObject({ on: null, connected: true })
    expect(slow.error).toBeTruthy()
    expect(good).toMatchObject({ on: false, error: null })
    expect(held.map((h) => h.signal?.aborted)).toEqual([true])
  })
})
