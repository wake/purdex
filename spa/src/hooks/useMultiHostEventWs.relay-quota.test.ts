// spa/src/hooks/useMultiHostEventWs.relay-quota.test.ts — compatibility: a daemon that still sends `team.relay_quota` is ignored.
// Harness as useMultiHostEventWs.unattended.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useRelayQuotaStore } from '../lib/team/relay-quota'

vi.mock('../lib/host-connection', () => ({
  checkHealth: vi.fn(async () => ({ daemon: 'connected', latency: 3, ticket: 'tk' })),
}))

const { useMultiHostEventWs } = await import('./useMultiHostEventWs')

const HOST = 'h1'

class FakeSocket {
  static OPEN = 1
  readyState = 0
  url: string
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  send = vi.fn()
  close = vi.fn(() => { this.readyState = 3 })
  constructor(url: string) { this.url = url; sockets.push(this) }
  emit(data: string) { this.onmessage?.({ data }) }
}

let sockets: FakeSocket[] = []

const ev = (over: Record<string, unknown> = {}) => ({ op: 'changed', root_session_id: 'r1', self_left: 3, member_pool_left: 2, rev: 4, ...over })
const frame = (value: unknown) => JSON.stringify({ type: 'team.relay_quota', session: '', value: JSON.stringify(value) })

beforeEach(() => {
  sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'mlab', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: {},
    activeHostId: HOST,
  })
  useSessionStore.setState({ fetchHost: vi.fn(async () => {}), replaceHost: vi.fn() } as never)
  useRelayQuotaStore.getState().reset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  useHostStore.getState().reset()
})

describe('useMultiHostEventWs team.relay_quota', () => {
  it('is ignored: no throw, the quota store is untouched', async () => {
    const reads = useRelayQuotaStore.getState().reads
    const view = renderHook(() => useMultiHostEventWs())
    await waitFor(() => expect(sockets).toHaveLength(1))
    expect(() => act(() => { sockets[0].emit(frame(ev())) })).not.toThrow()
    expect(useRelayQuotaStore.getState().reads).toBe(reads)
    expect(useRelayQuotaStore.getState().confirmed).toEqual({})
    view.unmount()
  })
})
