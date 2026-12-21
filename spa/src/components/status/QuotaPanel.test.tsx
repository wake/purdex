import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react'
import { HostQuotaSegments } from './UsageSegments'
import { clearHostQuotaState } from '../../hooks/useHostQuota'
import { useHostLookStore } from '../../stores/useHostLookStore'
import { useHostStore } from '../../stores/useHostStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import * as hostApi from '../../lib/host-api'

// Only the network is replaced: the real useHostQuota module and the real FloatingPanel run.
vi.mock('../../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../../lib/host-api')>()), hostFetch: vi.fn() }))
const hostFetch = vi.mocked(hostApi.hostFetch)

const NOW = 1_800_000_000_000
const H = 3_600_000
const win = (kind: string, used: number, at = NOW, extra: Record<string, unknown> = {}) => ({ kind, minutes: kind === '5h' ? 300 : 10080, percent_used: used, resets_at: NOW + 2 * H, at, ...extra })
const claude = (over: Record<string, unknown> = {}) => ({ provider: 'claude', account_id: 'a', label: 'dev@example.test', state: 'ok', at: NOW, windows: [win('5h', 24), win('7d', 40)], ...over })
const codex = (over: Record<string, unknown> = {}) => ({ provider: 'codex', account_id: 'b', label: 'codex@example.test', state: 'ok', at: NOW, windows: [win('5h', 80)], ...over })

let data: Record<string, unknown[]>
const calls = () => hostFetch.mock.calls.map((c) => [c[0], c[1]])
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })

function setup(perHost: Record<string, unknown[]>) {
  data = perHost
  const ids = Object.keys(perHost)
  useHostStore.setState({
    hosts: Object.fromEntries(ids.map((id, i) => [id, { id, name: `host-${id}`, ip: `1.2.3.${i + 1}`, port: 7860, order: i }])),
    hostOrder: ids, runtime: Object.fromEntries(ids.map((id) => [id, { status: 'connected' }])),
  } as never)
  useNexHostStore.setState({ byHost: Object.fromEntries(ids.map((id) => [id, { daemonCapabilities: ['quota.v1'] }])) } as never)
}

async function openList() {
  fireEvent.click(screen.getByTestId('status-quota-button'))
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  clearHostQuotaState()
  hostFetch.mockReset().mockImplementation(async (id) => new Response(JSON.stringify({ readings: data[id as string] ?? [] })) as never)
  Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
})
afterEach(() => { cleanup(); vi.useRealTimers(); useHostLookStore.setState({ looks: {} }) })

describe('quota button and list', () => {
  it('the bar segments are one button; the list is closed until pressed, pressing again closes it', async () => {
    setup({ h1: [claude(), codex()] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    const btn = screen.getByTestId('status-quota-button')
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByTestId('status-quota-codex').getAttribute('aria-label')).toContain('Codex')
    expect(screen.queryByTestId('quota-panel')).toBeNull()
    await openList()
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('quota-panel')).toBeTruthy()
    fireEvent.click(btn)
    expect(screen.queryByTestId('quota-panel')).toBeNull()
  })

  it('opening sends exactly one ?refresh=1 GET per host, on top of the bar\'s own read', async () => {
    setup({ h1: [claude(), codex()], h2: [claude()] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    expect(calls()).toEqual([['h1', '/api/quota']])
    hostFetch.mockClear()
    await openList()
    expect(hostFetch.mock.calls.map((c) => [c[0], c[1]])).toEqual(expect.arrayContaining([['h1', '/api/quota?refresh=1'], ['h2', '/api/quota?refresh=1']]))
    expect(hostFetch).toHaveBeenCalledTimes(2)
    expect(hostFetch).toHaveBeenCalledWith('h1', '/api/quota?refresh=1', expect.anything())
  })

  it('lists one row per account, tightest first, with the account name', async () => {
    setup({ h1: [claude(), codex()] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    const rows = screen.getAllByTestId('quota-account')
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('codex@example.test'), expect.stringContaining('dev@example.test')])
    // The bar's tooltips never carry the account name.
    expect(screen.getByTestId('status-quota-codex').getAttribute('title')).not.toContain('example.test')
  })

  it('a row opens to every window and balance, model windows under the provider\'s own name', async () => {
    setup({ h1: [claude({ windows: [win('5h', 24), win('model', 60, NOW, { label: 'Fable', minutes: 10080 })], balances: [{ kind: 'credits', remaining: 12.5 }] }), codex()] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    const row = screen.getAllByTestId('quota-account')[1]
    expect(within(row).queryAllByTestId('quota-window')).toHaveLength(0)
    fireEvent.click(within(row).getByRole('button'))
    expect(within(row).getAllByTestId('quota-window').map((w) => w.textContent)).toEqual([expect.stringContaining('Fable'), expect.stringContaining('5-hour')])
    expect(within(row).getByTestId('quota-balance').textContent).toBe('Credits12.5')
    expect(within(row).queryByTestId('quota-host-dot')).toBeNull() // one host: nothing to tell apart
  })

  it('a host whose accounts have no window (an API key, a login never read) still has the button: icon and a dash', async () => {
    setup({ h1: [codex({ state: 'api_key', windows: [], balances: [{ kind: 'credits', remaining: 3 }] })], h2: [claude()] })
    render(<HostQuotaSegments hostId="h1" />)
    await flush()
    expect(screen.getByTestId('status-quota-codex').textContent).toBe('—')
    await openList()
    expect(screen.getAllByTestId('quota-account')).toHaveLength(2)
  })

  it('without a window beside one that has: only the one with a window is in the bar', async () => {
    setup({ h1: [claude(), codex({ state: 'api_key', windows: [] })] })
    render(<HostQuotaSegments hostId="h1" />)
    await flush()
    expect(screen.queryByTestId('status-quota-codex')).toBeNull()
    expect(screen.getByTestId('status-seg-usage-five-hour')).toBeTruthy()
  })

  it('extra usage says what was spent out of the limit', async () => {
    setup({ h1: [claude({ balances: [{ kind: 'extra_usage', used: 12.5, limit: 50, currency: 'USD' }] })] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    fireEvent.click(within(screen.getByTestId('quota-account')).getByRole('button'))
    expect(screen.getByTestId('quota-balance').textContent).toBe('Extra usage12.5 / 50 USD')
  })

  it('the row and its ring say the same: provider, plan, which window the number is of, when it was read', async () => {
    setup({ h1: [claude({ plan: 'max' })] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    const tip = within(screen.getByTestId('quota-account')).getByRole('button').getAttribute('title')!
    expect(tip).toMatch(/^Claude max\nWeekly limit: 60% left \(40% used\) — resets in 2h.*\nRead at /)
    expect(screen.getByTestId('quota-row-ring').getAttribute('title')).toBe(tip)
  })

  it('the same account on two hosts is one row; each window\'s dot names the host its number came from', async () => {
    setup({
      h1: [claude({ windows: [win('5h', 10, NOW - 5), win('7d', 50, NOW)] })],
      h2: [claude({ windows: [win('5h', 20, NOW - 1), win('7d', 40, NOW - 9)] })],
    })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    expect(screen.getAllByTestId('quota-account')).toHaveLength(1)
    fireEvent.click(within(screen.getByTestId('quota-account')).getAllByRole('button')[0])
    const dots = screen.getAllByTestId('quota-window').map((w) => within(w).getByTestId('quota-host-dot').getAttribute('aria-label'))
    // 7d: h1 is newer; 5h: h2 is newer. The list is ordered by used share: 7d (50) then 5h (20).
    expect(dots).toEqual(['host-h1', 'host-h2'])
  })

  it('one host expired and one healthy: the row\'s tooltip says both', async () => {
    setup({ h1: [claude()], h2: [claude({ state: 'login_expired' })] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    const tip = within(screen.getByTestId('quota-account')).getAllByRole('button')[0].getAttribute('title')!
    expect(tip).toContain('host-h2: Login expired')
    expect(tip).toContain('host-h1: read at')
    expect(tip).toContain('host-h2: read at')
  })

  it('a host is named and coloured by this workbench\'s own look, not by its connection record', async () => {
    setup({ h1: [claude()], h2: [claude({ state: 'login_expired', windows: [win('5h', 90, NOW + 1)] })] })
    useHostLookStore.setState({ looks: { h2: { name: 'studio', color: '#ff6633' } } })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    const row = screen.getByTestId('quota-account')
    const dot = within(row).getByTestId('quota-host-dot')
    expect(dot.getAttribute('aria-label')).toBe('studio')
    expect(dot.style.background).not.toBe('')
    const tip = within(row).getAllByRole('button')[0].getAttribute('title')!
    expect(tip).toContain('studio: Login expired')
    expect(tip).not.toContain('host-h2')
  })

  it('Escape closes it and focus goes back to where it was before opening', async () => {
    setup({ h1: [claude()] })
    render(<div><input data-testid="term" /><HostQuotaSegments hostId="h1" keep /></div>)
    await flush()
    const term = screen.getByTestId('term')
    term.focus()
    // A mouse press on the button leaves focus where it was.
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    screen.getByTestId('status-quota-button').dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    await openList()
    expect(document.activeElement).not.toBe(term)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('quota-panel')).toBeNull()
    expect(document.activeElement).toBe(term)
  })

  it('pressing outside closes it and lets go of the other hosts: only the bar\'s own is read again', async () => {
    setup({ h1: [claude()], h2: [claude()] })
    render(<div><span data-testid="out">x</span><HostQuotaSegments hostId="h1" keep /></div>)
    await flush()
    await openList()
    fireEvent.mouseDown(screen.getByTestId('out'))
    expect(screen.queryByTestId('quota-panel')).toBeNull()
    hostFetch.mockClear()
    await act(async () => { await vi.advanceTimersByTimeAsync(11 * 60_000) })
    expect(calls()).toEqual([['h1', '/api/quota']])
  })

  it('a host re-pointed while the list is open is read again at once, and its old rows are gone', async () => {
    setup({ h1: [codex()], h2: [claude()] })
    render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    expect(screen.getAllByTestId('quota-account')).toHaveLength(2)
    hostFetch.mockClear()
    data.h2 = [claude({ account_id: 'z', label: 'other@example.test' })]
    act(() => useHostStore.setState((s) => ({ hosts: { ...s.hosts, h2: { ...s.hosts.h2, ip: '9.9.9.9' } } })))
    expect(screen.getAllByTestId('quota-account')).toHaveLength(1)
    await flush()
    expect(calls()).toContainEqual(['h2', '/api/quota?refresh=1'])
    expect(screen.getByText('other@example.test')).toBeTruthy()
  })

  it('leaving the page (unmount) closes it', async () => {
    setup({ h1: [claude()] })
    const view = render(<HostQuotaSegments hostId="h1" keep />)
    await flush()
    await openList()
    view.unmount()
    expect(screen.queryByTestId('quota-panel')).toBeNull()
  })
})
