// spa/src/hooks/useMultiHostEventWs.unknown-type.test.ts — a daemon may send a
// type this App does not know (`conversation.backend`, an external connector's
// signal). It must be ignored: no throw, no refetch, the gate untouched, and the
// frames after it still handled.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'

vi.mock('../lib/host-connection', () => ({
  checkHealth: vi.fn(async () => ({ daemon: 'connected', latency: 3, ticket: 'tk' })),
}))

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
let fetchHost: ReturnType<typeof vi.fn>
let replaceHost: ReturnType<typeof vi.fn>

beforeEach(() => {
  sockets = []
  fetchHost = vi.fn(async () => {})
  replaceHost = vi.fn()
  vi.stubGlobal('WebSocket', FakeSocket)
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'Host', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: {},
    activeHostId: HOST,
  })
  useSessionStore.setState({ fetchHost, replaceHost } as never)
})

afterEach(() => {
  vi.unstubAllGlobals()
  useHostStore.getState().reset()
})

describe('useMultiHostEventWs unknown event type', () => {
  it('ignores conversation.backend and still handles the frames around it', async () => {
    const view = renderHook(() => useMultiHostEventWs())
    await waitFor(() => expect(sockets).toHaveLength(1))
    act(() => { sockets[0].emit(JSON.stringify({ type: 'sessions', session: '', value: '[]' })) })
    expect(replaceHost).toHaveBeenCalledTimes(1)
    expect(useHostStore.getState().runtime[HOST]?.attachReady).toBe(true)
    fetchHost.mockClear()

    const backend = {
      type: 'conversation.backend', session: '',
      value: JSON.stringify({ provider: 'claude', session_id: 's1', backend: 'execution', execution_id: 'e1', tmux_session: 'abc', cause: 'handoff' }),
    }
    expect(() => { act(() => { sockets[0].emit(JSON.stringify(backend)) }) }).not.toThrow()
    expect(replaceHost).toHaveBeenCalledTimes(1)
    expect(fetchHost).not.toHaveBeenCalled()
    expect(useHostStore.getState().runtime[HOST]?.attachReady).toBe(true)

    act(() => { sockets[0].emit(JSON.stringify({ type: 'sessions', session: '', value: '[]' })) })
    expect(replaceHost).toHaveBeenCalledTimes(2)

    view.unmount()
  })
})
