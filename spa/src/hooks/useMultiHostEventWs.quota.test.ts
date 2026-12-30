// The host-events socket routes `quota.changed` to the quota readers and `accounts.changed` to the accounts store, only while the host's connection key is the one the socket was made for.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useExecutionListStore } from '../stores/useExecutionListStore'

vi.mock('../lib/host-connection', () => ({
  checkHealth: vi.fn(async () => ({ daemon: 'connected', latency: 3, ticket: 'tk' })),
}))
vi.mock('../lib/host-api', async (orig) => ({
  ...(await orig<typeof import('../lib/host-api')>()),
  fetchWsTicket: vi.fn(async () => 'tk2'),
  pinnedHostFetch: vi.fn(),
}))
vi.mock('../lib/nex/nex-api', () => ({ listExecutions: vi.fn() }))
vi.mock('../lib/nex/nex-sse', () => ({ openNexSse: vi.fn(() => ({ close: vi.fn() })) }))
vi.mock('../lib/team/approval-ws', () => ({ handleApprovalEvent: vi.fn() }))
vi.mock('../lib/pool/jobs-driver-live', () => ({ jobsDriver: { jobChanged: vi.fn(async () => {}), hostOpened: vi.fn() }, startJobsCatchUp: vi.fn(() => () => {}) }))

vi.mock('./useHostQuota', () => ({ quotaChanged: vi.fn() }))
const { quotaChanged: realQuotaChanged } = await import('./useHostQuota')
const quotaChanged = vi.mocked(realQuotaChanged)
vi.mock('../stores/useAccountsStore', () => ({ useAccountsStore: { getState: () => ({ noteChanged }) } }))
const noteChanged = vi.hoisted(() => vi.fn())
const { useMultiHostEventWs } = await import('./useMultiHostEventWs')

const HOST = 'h1'

class FakeSocket {
  static OPEN = 1
  readyState = 0
  binaryType = ''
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

beforeEach(() => {
  sockets = []
  quotaChanged.mockClear()
  noteChanged.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('WebSocket', FakeSocket)
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'Host', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST], runtime: {}, activeHostId: HOST,
  })
  useSessionStore.setState({ fetchHost: vi.fn(async () => {}), replaceHost: vi.fn() } as never)
  useExecutionListStore.setState({ onHello: vi.fn(), applyDelta: vi.fn() })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useHostStore.getState().reset()
})

const connect = async () => {
  const view = renderHook(() => useMultiHostEventWs())
  await waitFor(() => expect(sockets).toHaveLength(1))
  act(() => { sockets[0].onopen?.() })
  return view
}

const frame = JSON.stringify({ type: 'quota.changed', session: '', value: '{}' })

describe('useMultiHostEventWs quota.changed', () => {
  it('a quota.changed frame tells the quota readers which host it came from', async () => {
    const view = await connect()
    act(() => { sockets[0].emit(frame) })
    expect(quotaChanged).toHaveBeenCalledExactlyOnceWith(HOST)
    view.unmount()
  })

  it('a quota.changed frame from a connection the host has since left is dropped', async () => {
    const view = await connect()
    act(() => { useHostStore.setState({ hosts: { [HOST]: { id: HOST, name: 'Host', ip: '9.9.9.9', port: 7860, order: 0 } } }) })
    act(() => { sockets[0].emit(frame) })
    expect(quotaChanged).not.toHaveBeenCalled()
    view.unmount()
  })
})

describe('useMultiHostEventWs accounts.changed', () => {
  const accounts = JSON.stringify({ type: 'accounts.changed', session: '', value: '{"duplicate_of":"claude/a1"}' })

  it('hands the value to the accounts store for the host it came from', async () => {
    const view = await connect()
    act(() => { sockets[0].emit(accounts) })
    expect(noteChanged).toHaveBeenCalledExactlyOnceWith(HOST, '{"duplicate_of":"claude/a1"}')
    view.unmount()
  })

  it('a frame from a connection the host has since left is dropped', async () => {
    const view = await connect()
    act(() => { useHostStore.setState({ hosts: { [HOST]: { id: HOST, name: 'Host', ip: '9.9.9.9', port: 7860, order: 0 } } }) })
    act(() => { sockets[0].emit(accounts) })
    expect(noteChanged).not.toHaveBeenCalled()
    view.unmount()
  })
})
