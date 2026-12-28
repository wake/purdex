// spa/src/components/hosts/SessionsSection.title.test.tsx — a session's conversation title (the peer row) shows
// beside its tmux name, only for a row of the same tmux generation with a non-empty title.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { SessionsSection } from './SessionsSection'
import { useSessionStore } from '../../stores/useSessionStore'
import { useHostStore } from '../../stores/useHostStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { usePeerStore, emptyPeerHostEntry, type PeerRow } from '../../stores/usePeerStore'

const HOST = 'test-host'
const refresh = vi.fn(async () => {})

function row(over: Partial<PeerRow>): PeerRow {
  return { address: 'h/x', ref: '_abc123', title: 'mei · channel', titleSource: '', deliverable: true, reason: '', tmuxInstance: '1:100', agent: null, ...over }
}

function setup(opts: { instance?: string; peer?: Partial<PeerRow> | null; online?: boolean } = {}) {
  const { instance = '1:100', peer = {}, online = true } = opts
  useSessionStore.setState({ sessions: { [HOST]: [{ code: 'abc', name: 'ag-0123456789', cwd: '/tmp', mode: 'terminal', ...(instance ? { tmux_instance: instance } : {}) }] } })
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'mlab', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: { [HOST]: { status: online ? 'connected' : 'disconnected' } },
    activeHostId: HOST,
  })
  usePeerStore.setState({
    refresh,
    byHost: peer ? { [HOST]: { ...emptyPeerHostEntry(), rows: { abc: row(peer) } } } : {},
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

  it('refreshes the peer rows on mount when online, not when offline', () => {
    setup()
    expect(refresh).toHaveBeenCalledWith(HOST)
    cleanup()
    refresh.mockClear()
    setup({ online: false })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('shows no title on the row being renamed', () => {
    setup()
    fireEvent.click(screen.getByTitle('Rename'))
    expect(screen.queryByTestId('session-title-abc')).toBeNull()
  })
})
