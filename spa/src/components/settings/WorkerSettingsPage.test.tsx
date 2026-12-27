import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useNexHostStore } from '../../stores/useNexHostStore'

vi.mock('../../lib/nex/nex-api', () => ({ listExecutions: vi.fn().mockResolvedValue({ items: [], next_cursor: '' }), attachControl: vi.fn(), terminateExecution: vi.fn(), releaseLease: vi.fn(), archiveExecution: vi.fn() }))
vi.mock('../../lib/nex/nex-sse', () => ({ openNexSse: vi.fn() }))
// The nex host effects read the daemon's /api/info (#4038); no test here has a daemon, so it fails as it would with none.
vi.mock('../../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../../lib/host-api')>()), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../../lib/nex/conversations-api', () => ({ listConversations: vi.fn(() => new Promise(() => {})) }))
import { render, screen, fireEvent, act } from '@testing-library/react'
import { WorkerSettingsPage } from './WorkerSettingsPage'
import { useI18nStore } from '../../stores/useI18nStore'
import { clearWorkerSettingsTabs, registerWorkerSettingsTab } from '../../lib/worker-settings-tabs'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostStore } from '../../stores/useHostStore'
import { resetAndRegisterBuiltinModules } from '../../lib/__tests__/test-bootstrap-harness'

const Probe = ({ hostId }: { hostId?: string }) => <div data-testid="probe">{hostId ?? 'none'}</div>

describe('WorkerSettingsPage', () => {
  beforeEach(() => {
    resetAndRegisterBuiltinModules()
    useHostStore.setState({
      hosts: {
        a: { id: 'a', name: 'Alpha', ip: '1.1.1.1', port: 1, token: null } as never,
        b: { id: 'b', name: 'Beta', ip: '1.1.1.2', port: 1, token: null } as never,
      },
      hostOrder: ['a', 'b'],
    })
    useShownHostsStore.setState({ ids: ['a', 'b'] })
  })

  it('shows Appearance first, then a host picker on the Workers tab', () => {
    render(<WorkerSettingsPage />)
    expect(screen.getByTestId('worker-settings-tab-appearance')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('worker-settings-host-picker')).toBeNull()
    fireEvent.click(screen.getByTestId('worker-settings-tab-workers'))
    expect(screen.getByTestId('worker-settings-tab-workers')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('worker-settings-host-picker')).toBeInTheDocument()
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
  })

  it('passes the picked host (default first) to a host-scoped tab', () => {
    clearWorkerSettingsTabs()
    registerWorkerSettingsTab({ id: 'p', labelKey: 'p', order: 0, hostScoped: true, component: Probe })
    render(<WorkerSettingsPage />)
    expect(screen.getByTestId('probe')).toHaveTextContent('a')
    fireEvent.click(screen.getByText('Beta'))
    expect(screen.getByTestId('probe')).toHaveTextContent('b')
  })

  it('the tabs are 外觀 / Workers / 已退出 / 已消失 / 測試用, in that order (spec §13.3, test tab §3)', () => {
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    try {
      render(<WorkerSettingsPage />)
      const tabs = screen.getAllByRole('tab')
      expect(tabs.map((x) => x.getAttribute('data-testid'))).toEqual([
        'worker-settings-tab-appearance', 'worker-settings-tab-workers', 'worker-settings-tab-exited', 'worker-settings-tab-gone',
        'worker-settings-tab-test',
      ])
      expect(tabs.map((x) => x.textContent)).toEqual(['外觀', 'Workers', '已退出', '已消失', '測試用'])
    } finally {
      act(() => { useI18nStore.getState().setLocale('en') })
    }
  })

  it('已消失 is host-scoped: it gets the host picker and its host', () => {
    render(<WorkerSettingsPage />)
    fireEvent.click(screen.getByTestId('worker-settings-tab-gone'))
    expect(screen.getByTestId('worker-settings-tab-gone')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('worker-settings-host-picker')).toBeInTheDocument()
    expect(screen.getByTestId('worker-gone-search')).toBeInTheDocument()
  })

  it('the tab strip follows the tabs keyboard model', () => {
    render(<WorkerSettingsPage />)
    const a = screen.getByTestId('worker-settings-tab-appearance')
    const w = screen.getByTestId('worker-settings-tab-workers')
    expect(a).toHaveAttribute('tabindex', '0')
    expect(w).toHaveAttribute('tabindex', '-1')
    const panel = screen.getByRole('tabpanel')
    expect(a).toHaveAttribute('aria-controls', panel.id)
    expect(panel).toHaveAttribute('aria-labelledby', a.id)
    fireEvent.keyDown(a, { key: 'ArrowRight' })
    expect(w).toHaveAttribute('aria-selected', 'true')
    expect(w).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', w.id)
    const x = screen.getByTestId('worker-settings-tab-exited')
    const g = screen.getByTestId('worker-settings-tab-gone')
    fireEvent.keyDown(w, { key: 'ArrowRight' })
    expect(x).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(x, { key: 'ArrowRight' })
    expect(g).toHaveAttribute('aria-selected', 'true')
    const z = screen.getByTestId('worker-settings-tab-test')
    fireEvent.keyDown(g, { key: 'ArrowRight' })
    expect(z).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(z, { key: 'ArrowRight' })
    expect(a).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(a, { key: 'End' })
    expect(z).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(z, { key: 'Home' })
    expect(a).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(a, { key: 'ArrowLeft' })
    expect(z).toHaveAttribute('aria-selected', 'true')
  })

  it('the Workers tab shows a disabled / unavailable host state instead of loading', () => {
    const base = { info: null, capabilities: null, error: null, fetchedAt: 1, generation: 1, fingerprint: 'x' }
    useNexHostStore.setState({
      byHost: { a: { ...base, phase: 'disabled' } as never, b: { ...base, phase: 'unavailable', error: 'nope' } as never },
      ensure: vi.fn().mockResolvedValue(undefined),
    })
    render(<WorkerSettingsPage />)
    fireEvent.click(screen.getByTestId('worker-settings-tab-workers'))
    expect(screen.getByTestId('worker-settings-live-disabled')).toBeInTheDocument()
    expect(screen.queryByTestId('worker-settings-live-loading')).toBeNull()
    fireEvent.click(screen.getByText('Beta'))
    expect(screen.getByTestId('worker-settings-live-unavailable')).toHaveTextContent('nope')
    expect(screen.queryByTestId('worker-settings-live-loading')).toBeNull()
  })

  it('shows the no-hosts copy when no host is shown', () => {
    clearWorkerSettingsTabs()
    registerWorkerSettingsTab({ id: 'p', labelKey: 'p', order: 0, hostScoped: true, component: Probe })
    useHostStore.setState({ hosts: {}, hostOrder: [] })
    render(<WorkerSettingsPage />)
    expect(screen.getByTestId('worker-settings-no-hosts')).toBeInTheDocument()
    expect(screen.queryByTestId('probe')).toBeNull()
  })
})
