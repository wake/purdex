// Editor file watching on the host-events socket: the URL opts in with fs=v1, `fs.changed` is handed to the editor, and a
// connection that opened tells the editor so.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useExecutionListStore } from '../stores/useExecutionListStore'
import { handleFsEvent, editorWatchOpened } from '../lib/editor-watch'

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
vi.mock('../lib/editor-watch', () => ({ handleFsEvent: vi.fn(() => false), editorWatchOpened: vi.fn() }))
vi.mock('../lib/team/approval-ws', () => ({ handleApprovalEvent: vi.fn() }))

const { useMultiHostEventWs } = await import('./useMultiHostEventWs')
const { pinnedHostFetch } = await import('../lib/host-api')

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
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.mocked(pinnedHostFetch).mockReset()
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'Host', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: {},
    activeHostId: HOST,
  })
  useSessionStore.setState({ fetchHost: vi.fn(async () => {}), replaceHost: vi.fn() } as never)
  useExecutionListStore.setState({ onHello: vi.fn(), applyDelta: vi.fn() })
  vi.mocked(handleFsEvent).mockClear()
  vi.mocked(editorWatchOpened).mockClear()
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
const fsFrame = JSON.stringify({ type: 'fs.changed', session: '', value: '{"files":[]}' })

describe('useMultiHostEventWs fs=v1', () => {
  it('the URL opts in with fs=v1, next to reads=v1', async () => {
    const view = await connect()
    const u = new URL(sockets[0].url)
    expect(u.searchParams.getAll('fs')).toEqual(['v1'])
    expect(u.searchParams.getAll('reads')).toEqual(['v1'])
    view.unmount()
  })

  it('an opened connection tells the editor which host it was', async () => {
    const view = await connect()
    expect(editorWatchOpened).toHaveBeenCalledWith(HOST)
    view.unmount()
  })

  it('fs.changed is handed to the editor with the host of the connection', async () => {
    vi.mocked(handleFsEvent).mockReturnValue(true)
    const view = await connect()
    act(() => { sockets[0].emit(fsFrame) })
    expect(handleFsEvent).toHaveBeenCalledWith(HOST, expect.objectContaining({ type: 'fs.changed' }))
    view.unmount()
  })

  it('fs.changed queued on the socket of a re-pointed host is dropped', async () => {
    vi.mocked(handleFsEvent).mockReturnValue(true)
    const view = await connect()
    // the host store changes first; the effect that closes the old socket has not run yet (same act)
    act(() => {
      useHostStore.setState({ hosts: { [HOST]: { id: HOST, name: 'Host', ip: '9.9.9.9', port: 7860, order: 0 } } })
      sockets[0].emit(fsFrame)
    })
    expect(handleFsEvent).not.toHaveBeenCalled()
    view.unmount()
  })

  it('and so is one queued on the socket of a removed host', async () => {
    vi.mocked(handleFsEvent).mockReturnValue(true)
    const view = await connect()
    act(() => {
      useHostStore.setState({ hosts: {}, hostOrder: [] })
      sockets[0].emit(fsFrame)
    })
    expect(handleFsEvent).not.toHaveBeenCalled()
    view.unmount()
  })
})
