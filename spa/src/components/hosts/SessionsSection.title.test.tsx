// spa/src/components/hosts/SessionsSection.title.test.tsx — a session's conversation title (the peer row) shows
// beside its tmux name, only for a row of the same tmux generation with a non-empty title.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { SessionsSection } from './SessionsSection'
import { useSessionStore } from '../../stores/useSessionStore'
import { useHostStore } from '../../stores/useHostStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { usePeerStore, emptyPeerHostEntry, type PeerRow } from '../../stores/usePeerStore'
import { PEER_STALE_AFTER_MS } from '../../hooks/usePeerInfo'

const HOST = 'test-host'
const refresh = vi.fn(async () => {})

function row(over: Partial<PeerRow>): PeerRow {
  return { address: 'h/x', ref: '_abc123', title: 'mei · channel', titleSource: '', deliverable: true, reason: '', tmuxInstance: '1:100', agent: null, ...over }
}

function setup(opts: { instance?: string; peer?: Partial<PeerRow> | null; online?: boolean; fetchedAt?: number } = {}) {
  const { instance = '1:100', peer = {}, online = true, fetchedAt = Date.now() } = opts
  useSessionStore.setState({ sessions: { [HOST]: [{ code: 'abc', name: 'ag-0123456789', cwd: '/tmp', mode: 'terminal', ...(instance ? { tmux_instance: instance } : {}) }] } })
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'mlab', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: { [HOST]: { status: online ? 'connected' : 'disconnected' } },
    activeHostId: HOST,
  })
  usePeerStore.setState({
    refresh,
    byHost: peer ? { [HOST]: { ...emptyPeerHostEntry(), fetchedAt, rows: { abc: row(peer) } } } : {},
  } as never)
  return render(<SessionsSection hostId={HOST} />)
}

beforeEach(() => {
  cleanup()
  refresh.mockClear()
  useShownHostsStore.setState({ ids: [HOST] })
})
afterEach(() => cleanup())

describe('SessionsSection conversation title', () => {
  it('shows the title beside the tmux name for a row of the same generation', () => {
    setup()
    expect(screen.getByText('ag-0123456789')).toBeInTheDocument()
    expect(screen.getByTestId('session-title-abc')).toHaveTextContent('mei · channel')
  })

  it('shows nothing for a different generation', () => {
    setup({ peer: { tmuxInstance: '2:200' } })
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
  })

  it('shows nothing when either side of the generation is empty', () => {
    setup({ peer: { tmuxInstance: '' } })
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
    cleanup()
    setup({ instance: '' })
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
  })

  it('shows nothing without a row, or with an empty title; the name stays', () => {
    setup({ peer: null })
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
    expect(screen.getByText('ag-0123456789')).toBeInTheDocument()
    cleanup()
    setup({ peer: { title: '' } })
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
    expect(screen.getByText('ag-0123456789')).toBeInTheDocument()
  })

  it('fetches the host once when it was never fetched and is online', () => {
    setup({ peer: null })
    expect(refresh).toHaveBeenCalledWith(HOST)
  })

  it('does not fetch while the host data is fresh', () => {
    setup()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('re-reads when the host data is older than PEER_STALE_AFTER_MS', () => {
    setup({ fetchedAt: Date.now() - PEER_STALE_AFTER_MS - 1000 })
    expect(refresh).toHaveBeenCalledWith(HOST)
  })

  it('does not fetch while offline', () => {
    setup({ peer: null, online: false })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a changed session list does not trigger a fetch while the data is fresh', () => {
    setup()
    act(() => {
      useSessionStore.setState({ sessions: { [HOST]: [
        { code: 'abc', name: 'ag-0123456789', cwd: '/tmp', mode: 'terminal', tmux_instance: '1:100' },
        { code: 'def', name: 'other', cwd: '/tmp', mode: 'terminal', tmux_instance: '1:100' },
      ] } })
    })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('truncates a long title instead of widening the table', () => {
    setup()
    expect(screen.getByTestId('session-title-abc')).toHaveClass('truncate')
  })

  it('shows no title on the row being renamed', () => {
    setup()
    fireEvent.click(screen.getByTitle('Rename'))
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
  })
})
