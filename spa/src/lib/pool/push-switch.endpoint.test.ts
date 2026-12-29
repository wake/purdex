// #4340: the push switch waits for a host by its id, and a host id is not a daemon. A press made for one daemon must
// not be written to another one the host was pointed at meanwhile. Only fetch is fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHostStore } from '../../stores/useHostStore'
import { clearPushQueue, pendingPush, writePushAll } from './push-switch'

const H = 'h1'
const A = '192.0.2.1'
const B = '192.0.2.2'

interface Daemon { hostId: string; push: boolean; revision: number }
let daemons: Record<string, Daemon>
let puts: Array<{ ip: string; push: boolean; baseRevision: number }>
/** Called before an answer is given; lets a test move the host while a request is in the air. */
let before: (method: string, ip: string) => void

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const setHost = (ip: string, daemonId?: string) => useHostStore.setState({
  hosts: { [H]: { id: H, name: 'mlab', ip, port: 7860, order: 0, ...(daemonId ? { daemonId } : {}) } }, hostOrder: [H], activeHostId: H,
})
const setStatus = (status: 'connected' | 'disconnected') => useHostStore.setState({ runtime: { [H]: { status } } })
const press = () => writePushAll(true, [{ hostConfigId: H, alias: 'mlab', connected: true, on: false, revision: null, error: null }])
/** Point the host elsewhere the way the App does (it drops the stored daemon id), then let it connect. */
const moveAndConnect = (ip: string) => {
  useHostStore.getState().updateHost(H, { ip })
  setStatus('connected')
}

beforeEach(() => {
  clearPushQueue()
  puts = []
  before = () => {}
  daemons = { [A]: { hostId: 'daemon-a', push: false, revision: 3 }, [B]: { hostId: 'daemon-b', push: false, revision: 40 } }
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { hostname, pathname } = new URL(input)
    const d = daemons[hostname]
    const method = init?.method ?? 'GET'
    if (pathname === '/api/info') return json({ host_id: d.hostId })
    if (method === 'GET') {
      const body = { wwdAlerts: { items: { push: d.push }, revision: d.revision } }
      before(method, hostname)
      return json(body)
    }
    const { items, baseRevision } = JSON.parse(String(init?.body)) as { items: { push: boolean }; baseRevision: number }
    puts.push({ ip: hostname, push: items.push, baseRevision })
    before(method, hostname)
    if (baseRevision !== d.revision) return json({ items: { push: d.push }, revision: d.revision }, 409)
    d.push = items.push
    d.revision += 1
    return json({ items, revision: d.revision })
  }))
  setHost(A, 'daemon-a')
  setStatus('connected')
})
afterEach(() => {
  clearPushQueue()
  vi.unstubAllGlobals()
})

describe('a press waiting for an offline host', () => {
  it('is dropped when the host connects as another daemon', async () => {
    setStatus('disconnected')
    await press()
    expect(pendingPush()).toEqual([H])
    moveAndConnect(B)
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([])
    expect(daemons[B].push).toBe(false)
  })

  it('is written when the same daemon answers at a new address', async () => {
    setStatus('disconnected')
    await press()
    daemons[B] = daemons[A]
    moveAndConnect(B)
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([{ ip: B, push: true, baseRevision: 3 }])
  })

  it('is dropped after a move when either side has no daemon id to compare', async () => {
    setHost(A) // never learned one
    setStatus('disconnected')
    await press()
    moveAndConnect(B)
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([])

    setHost(A, 'daemon-a')
    setStatus('disconnected')
    await press()
    daemons[B].hostId = ''
    moveAndConnect(B)
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([])
  })

  it('is dropped when another daemon answers at the same address', async () => {
    setStatus('disconnected')
    await press()
    daemons[A] = { hostId: 'daemon-c', push: false, revision: 7 }
    setStatus('connected')
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([])
  })

  it('is written at the same address when the daemon there reports no id', async () => {
    setStatus('disconnected')
    await press()
    daemons[A].hostId = ''
    setStatus('connected')
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([{ ip: A, push: true, baseRevision: 3 }])
  })

  it('does not trust a stored daemon id this address was already seen to contradict', async () => {
    setHost(A, 'daemon-b')
    useHostStore.setState({ runtime: { [H]: { status: 'disconnected', daemonIdMismatch: { stored: 'daemon-b', observed: 'daemon-a', endpoint: `${A}:7860` } } } })
    await press()
    moveAndConnect(B)
    await vi.waitFor(() => expect(pendingPush()).toEqual([]))
    expect(puts).toEqual([])
  })
})

describe('one press, several hosts', () => {
  const H2 = 'h2'
  const A2 = '192.0.2.3'
  const pressBoth = (second: 'connected' | 'disconnected') => {
    daemons[A2] = { hostId: 'daemon-a2', push: false, revision: 5 }
    useHostStore.setState((s) => ({
      hosts: { ...s.hosts, [H2]: { id: H2, name: 'air26', ip: A2, port: 7860, order: 1, daemonId: 'daemon-a2' } },
      hostOrder: [H, H2], runtime: { [H]: { status: 'connected' }, [H2]: { status: second } },
    }))
    const target = { connected: true, on: false, revision: null, error: null }
    return writePushAll(true, [{ ...target, hostConfigId: H, alias: 'mlab' }, { ...target, hostConfigId: H2, alias: 'air26' }])
  }

  it('a host that moves while the ones before it are written is not written at its new address', async () => {
    before = (method, ip) => { if (method === 'PUT' && ip === A) useHostStore.getState().updateHost(H2, { ip: B }) }
    const results = await pressBoth('connected')
    expect(puts.map((p) => p.ip)).toEqual([A])
    expect(results.map((r) => r.ok)).toEqual([true, false])
  })

  it('an offline host that connects as another daemon at the same address meanwhile is not written', async () => {
    before = (method, ip) => {
      if (method !== 'PUT' || ip !== A) return
      daemons[A2].hostId = 'daemon-c'
      useHostStore.getState().setRuntime(H2, { status: 'connected' })
    }
    const results = await pressBoth('disconnected')
    expect(puts.map((p) => p.ip)).toEqual([A])
    expect(results.map((r) => r.ok)).toEqual([true, false])
  })

  it('a write that fails does not take a later press for the same value with it', async () => {
    const realFetch = vi.mocked(fetch).getMockImplementation()!
    let second!: ReturnType<typeof press>
    let refused = false
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method !== 'PUT' || refused) return realFetch(input, init)
      refused = true
      second = press() // while the first PUT is in the air
      return json({ error: 'boom' }, 500)
    })
    const [first] = await press()
    expect(first.ok).toBe(false)
    expect((await second)[0].ok).toBe(true)
    expect(puts).toEqual([{ ip: A, push: true, baseRevision: 3 }])
  })
})

describe('a host that moves while its write is under way', () => {
  it('between the read and the write: nothing is written, and the press fails', async () => {
    before = (method, ip) => { if (method === 'GET' && ip === A) useHostStore.getState().updateHost(H, { ip: B }) }
    const [r] = await press()
    expect(puts).toEqual([])
    expect(r).toMatchObject({ hostConfigId: H, ok: false })
    expect(pendingPush()).toEqual([])
  })

  it('before a 409 is sent again: the second write does not go to the new daemon', async () => {
    before = (method, ip) => {
      if (method === 'GET' && ip === A) daemons[A].revision += 1 // someone else wrote meanwhile
      if (method === 'PUT' && ip === A) useHostStore.getState().updateHost(H, { ip: B })
    }
    const [r] = await press()
    expect(puts).toEqual([{ ip: A, push: true, baseRevision: 3 }])
    expect(r.ok).toBe(false)
    expect(daemons[B].push).toBe(false)
  })
})
