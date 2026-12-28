import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { FleetCells } from './FleetCells'
import { openWatchArea } from '../../features/workspace/lib/open-watch-area'
import { watchJobs } from '../../lib/pool/jobs-driver-live'
import { usePoolStore } from '../../lib/pool/store'
import { resetRememberedPoolHosts } from '../../lib/pool/use-monitor-hosts'
import { usePoolHostsStore } from '../../stores/usePoolHostsStore'
import { useHostStore } from '../../stores/useHostStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { parseFacts, parseHostsAnswer } from '../../lib/pool/parse'
import darwinJson from '../../lib/pool/__fixtures__/facts_darwin.json'
import hostsJson from '../../lib/pool/__fixtures__/pool_hosts_response.json'
import type { PoolHost } from '../../lib/pool/types'

// No test here has a daemon (#4038): these reads fail as they would with none, instead of reaching the network.
vi.mock('../../lib/pool/alerts-api', async (orig) => ({ ...(await orig<typeof import('../../lib/pool/alerts-api')>()), fetchHostAlerts: () => Promise.reject(new Error('no network')) }))
vi.mock('../../lib/team/approval-api', async (orig) => {
  const o = await orig<typeof import('../../lib/team/approval-api')>()
  // what send throws when the transport fails
  return { ...o, send: () => Promise.reject(new o.ApprovalApiError(0, 'network', 'no network')) }
})

vi.mock('../../features/workspace/lib/open-watch-area', () => ({ openWatchArea: vi.fn() }))
const release = vi.fn()
vi.mock('../../lib/pool/jobs-driver-live', () => ({ watchJobs: vi.fn(() => release) }))

const A = '82b11c521df16c12'
const B = '0123456789abcdef'
const C = 'aaaaaaaaaaaaaaaa'
const facts = parseFacts(darwinJson)!
const base = parseHostsAnswer(hostsJson)![0]
const host = (host_id: string, alias: string, over: Partial<PoolHost> = {}): PoolHost => ({ ...base, host_id, alias, reachable: true, facts: { ...facts, at: Date.now() }, ...over }) as PoolHost
const answer = (hosts: PoolHost[]) => usePoolStore.setState({ hosts, sourceHostId: 'cfg-a' } as never)

beforeEach(() => {
  vi.mocked(openWatchArea).mockClear()
  vi.mocked(watchJobs).mockClear()
  release.mockClear()
  resetRememberedPoolHosts()
  usePoolStore.setState({ start: vi.fn(), stop: vi.fn(), hosts: [], sourceHostId: null, lastFactsAt: {}, error: null } as never)
  usePoolHostsStore.setState({ order: [], looks: {} })
  useHostStore.setState({ hosts: {}, hostOrder: [], runtime: {} } as never)
  useNexHostStore.setState({ byHost: {} } as never)
})

describe('FleetCells — from the pool only', () => {
  it('nothing to show: nothing rendered', () => {
    const { container } = render(<FleetCells variant="wide" />)
    expect(container.firstChild).toBeNull()
  })
  it('one cell per pool host in the pool\'s order, in the strip of the variant', () => {
    answer([host(A, 'mlab'), host(B, 'mserv'), host(C, 'air26')])
    render(<FleetCells variant="wide" />)
    const strip = screen.getByTestId('fleet-cells')
    expect(strip.dataset.variant).toBe('wide')
    expect(within(strip).getAllByTestId(/^host-tile-/).map((e) => e.dataset.variant)).toEqual(['wide', 'wide', 'wide'])
    expect(within(strip).getAllByTestId(/^host-tile-/).map((e) => e.getAttribute('data-testid'))).toEqual([`host-tile-${A}`, `host-tile-${B}`, `host-tile-${C}`])
  })
  it('the stored order wins; the rest follow (M13)', () => {
    answer([host(A, 'mlab'), host(B, 'mserv'), host(C, 'air26')])
    usePoolHostsStore.setState({ order: [C, A] })
    render(<FleetCells variant="narrow" />)
    expect(screen.getAllByTestId(/^host-tile-/).map((e) => e.getAttribute('data-testid'))).toEqual([`host-tile-${C}`, `host-tile-${A}`, `host-tile-${B}`])
    expect(screen.getByTestId('fleet-cells').dataset.variant).toBe('narrow')
  })
  it('a host\'s colour and icon come from its look in the pool hosts store', () => {
    answer([host(A, 'mlab')])
    usePoolHostsStore.setState({ looks: { [A]: { icon: 'Cube', colors: { console: { main: { color: '#ff0000', alpha: 100 } } } as never } } })
    render(<FleetCells variant="wide" />)
    expect(screen.getByTestId(`host-badge-${A}`)).toBeTruthy()
  })
  it('a host that is not ok keeps its cell: the badge dimmed', () => {
    answer([host(A, 'mlab', { reachable: false, facts: null, liveness: 'host_down' })])
    render(<FleetCells variant="wide" />)
    expect(screen.getByTestId(`host-badge-dim-${A}`).className).toContain('opacity-40')
  })
  it('a fleet host the pool does not list is not drawn: the fleet is not read', () => {
    answer([host(A, 'mlab')])
    render(<FleetCells variant="wide" />)
    expect(screen.getAllByTestId(/^host-tile-/)).toHaveLength(1)
  })
  it('click opens the watcher area on that pool host (id and alias)', () => {
    answer([host(A, 'mlab'), host(B, 'mserv')])
    render(<FleetCells variant="wide" />)
    fireEvent.click(screen.getByTestId(`host-tile-${B}`))
    expect(openWatchArea).toHaveBeenCalledWith({ poolHost: { hostId: B, alias: 'mserv' }, sub: 'monitor' })
  })
})

describe('FleetCells — the queue strip and the jobs driver (MON-3a)', () => {
  it('the wide bar has the strip above the cells, inside the strip of cells', () => {
    answer([host(A, 'mlab')])
    render(<FleetCells variant="wide" />)
    const strip = screen.getByTestId('fleet-cells')
    expect(within(strip).getByTestId('queue-strip')).toBeTruthy()
    expect(strip.firstElementChild!.contains(screen.getByTestId('queue-strip'))).toBe(true)
  })
  it('an answered pool with no host keeps the wide strip (grey) and the narrow counts (two grey 0s)', () => {
    answer([])
    const wide = render(<FleetCells variant="wide" />)
    expect(screen.getByTestId('queue-strip')).toBeTruthy()
    expect(screen.queryAllByTestId(/^host-tile-/)).toHaveLength(0)
    wide.unmount()
    render(<FleetCells variant="narrow" />)
    expect(screen.getByTestId('queue-count-heavy').textContent).toBe('0')
    expect(screen.getByTestId('queue-count-light').textContent).toBe('0')
    expect(screen.queryAllByTestId(/^narrow-block-/)).toHaveLength(0)
  })
  it('a pool never read or failed with no kept list: nothing wide, but the narrow counts stay as two grey 0s (M15, M25)', () => {
    const wide = render(<FleetCells variant="wide" />)
    expect(wide.container.firstChild).toBeNull()
    wide.unmount()
    render(<FleetCells variant="narrow" />)
    expect(screen.getByTestId('queue-count-heavy').textContent).toBe('0')
    expect(screen.getByTestId('queue-count-light').className).toContain('bg-surface-hover')
    expect(screen.queryAllByTestId(/^narrow-block-/)).toHaveLength(0)
    fireEvent.mouseEnter(screen.getByTestId('queue-counts'))
    expect(screen.getByTestId('queue-unreadable')).toBeTruthy()
  })
  it('a pool never read draws nothing at all', () => {
    const { container } = render(<FleetCells variant="wide" />)
    expect(container.firstChild).toBeNull()
  })
  it('the narrow bar has the two counts above the cells, not the strip (M15)', () => {
    answer([host(A, 'mlab')])
    render(<FleetCells variant="narrow" />)
    expect(screen.queryByTestId('queue-strip')).toBeNull()
    const bar = screen.getByTestId('fleet-cells')
    expect(bar.firstElementChild).toBe(screen.getByTestId('queue-counts'))
    expect(screen.getAllByTestId(/^narrow-block-/)).toHaveLength(1)
  })
  it('the wide bar has no counts', () => {
    answer([host(A, 'mlab')])
    render(<FleetCells variant="wide" />)
    expect(screen.queryByTestId('queue-counts')).toBeNull()
  })
  it('mounting starts watching the pool\'s jobs and unmounting lets go', () => {
    answer([host(A, 'mlab')])
    const { unmount } = render(<FleetCells variant="narrow" />)
    expect(watchJobs).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
    unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })
})
