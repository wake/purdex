import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useEffect } from 'react'
import { render, screen, cleanup, fireEvent, createEvent, act, type RenderResult } from '@testing-library/react'
import { PaneLayoutRenderer } from './PaneLayoutRenderer'
import { HandoffDialogHost } from './HandoffDialogHost'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { countLeaves } from '../lib/pane-tree'
import { useModuleEnabledStore } from '../stores/useModuleEnabledStore'
import { useTabStore } from '../stores/useTabStore'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { useAgentStore } from '../stores/useAgentStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { useUndoToast } from '../stores/useUndoToast'
import { useHandoffDialogStore } from '../stores/useHandoffDialogStore'
import { compositeKey } from '../lib/composite-key'
import { handToNex } from '../lib/nex/handoff'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useHostStore } from '../stores/useHostStore'
import { useExecutionStore } from '../stores/useExecutionStore'
import { SessionPaneContent } from './SessionPaneContent'
import { fetchWsTicket } from '../lib/host-api'
import { attachControl, releaseLease, renewLease } from '../lib/nex/nex-api'
import { useExecutionLease, type ExecutionLeaseApi } from '../hooks/useExecutionLease'
import { syncIdOfSync } from '../lib/profile/host-identity'
import { setHostShown } from '../lib/shown-hosts'
import type { ExecutionContent, Pane, PaneContent, PaneLayout, Tab, TmuxSessionContent } from '../types/tab'

vi.mock('../lib/nex/handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/nex/handoff')>()),
  handToNex: vi.fn(),
}))
const mockedHandToNex = vi.mocked(handToNex)

// The pane gate (H2d-4) renders the REAL `SessionPaneContent` for tmux leaves in its own suite; the terminal view
// asks for its ticket on mount like the real one, so "no ticket" means "nothing tried to attach".
vi.mock('./TerminalView', () => ({
  default: (props: { getTicket: () => Promise<string> }) => {
    void props.getTicket()
    return <div data-testid="terminal-view" />
  },
}))
vi.mock('./TerminatedPane', () => ({
  TerminatedPane: () => (
    <div data-testid="terminated-pane"><button>Rebuild</button><div data-testid="session-picker" /></div>
  ),
}))
vi.mock('../lib/host-api', async (orig) => ({
  ...(await orig<typeof import('../lib/host-api')>()),
  fetchWsTicket: vi.fn(async () => 'ticket'),
  // the pane's cwd and provenance probes read the daemon (#4038); no test here has one
  fetchSessionCwd: () => Promise.reject(new Error('no network')),
  fetchSessionProvenance: () => Promise.reject(new Error('no network')),
}))
vi.mock('../lib/nex/nex-api', async (orig) => ({
  ...(await orig<typeof import('../lib/nex/nex-api')>()),
  attachControl: vi.fn(), renewLease: vi.fn(), releaseLease: vi.fn(),
}))
vi.mock('../lib/nex/lease-ttl', () => ({ getLeaseTtlSeconds: vi.fn(async () => 30), DEFAULT_LEASE_TTL_S: 120 }))

beforeEach(() => {
  cleanup()
  clearModuleRegistry()
  useModuleEnabledStore.setState({ enabled: {}, baseline: null })
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null })
})

describe('PaneLayoutRenderer', () => {
  it('renders the correct component for a registered kind', () => {
    registerModule({
      id: 'dashboard',
      name: 'Dashboard',
      panes: [{
        kind: 'dashboard',
        component: ({ pane }) => <div data-testid="dashboard">Dashboard:{pane.id}</div>,
      }],
    })
    const layout: PaneLayout = {
      type: 'leaf',
      pane: { id: 'p1', content: { kind: 'dashboard' } },
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('dashboard')).toBeTruthy()
    expect(screen.getByTestId('dashboard').textContent).toBe('Dashboard:p1')
  })

  it('shows fallback for an unregistered kind', () => {
    const layout: PaneLayout = {
      type: 'leaf',
      pane: { id: 'p1', content: { kind: 'settings', scope: 'global' } },
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={false} />)
    expect(screen.getByText(/No renderer for/)).toBeTruthy()
    expect(screen.getByText(/settings/)).toBeTruthy()
  })

  it('passes isActive prop to the rendered component', () => {
    registerModule({
      id: 'history',
      name: 'History',
      panes: [{
        kind: 'history',
        component: ({ isActive }) => (
          <div data-testid="history">{isActive ? 'active' : 'inactive'}</div>
        ),
      }],
    })
    const layout: PaneLayout = {
      type: 'leaf',
      pane: { id: 'p2', content: { kind: 'history' } },
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={false} />)
    expect(screen.getByTestId('history').textContent).toBe('inactive')
  })

  it('shows fallback for empty split children', () => {
    const layout: PaneLayout = {
      type: 'split',
      id: 's1',
      direction: 'h',
      children: [],
      sizes: [],
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    expect(screen.getByText(/Empty split layout/)).toBeTruthy()
  })

  it('renders all children of a split layout', () => {
    registerModule({
      id: 'dashboard-multi',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
    const layout: PaneLayout = {
      type: 'split', id: 's1', direction: 'h',
      children: [
        { type: 'leaf', pane: { id: 'left', content: { kind: 'dashboard' } } },
        { type: 'leaf', pane: { id: 'right', content: { kind: 'dashboard' } } },
      ],
      sizes: [50, 50],
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('dash-left')).toBeTruthy()
    expect(screen.getByTestId('dash-right')).toBeTruthy()
  })

  it('split container claims height via h-full (not flex-1) so panes stay bounded under a block parent', () => {
    // A top-level split mounts under TabContent's `.absolute inset-0` BLOCK
    // wrapper, where flex-1 is inert — the container would collapse to content
    // height and an overflow-y-auto region inside any pane could never scroll
    // (verified by layout measurement in split-pane-scroll headless repro).
    // h-full resolves against the absolute wrapper's definite height. Guard the
    // class so a refactor can't silently regress split-pane scrolling.
    registerModule({
      id: 'dashboard-split-root',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div>{pane.id}</div> }],
    })
    const layout: PaneLayout = {
      type: 'split', id: 's1', direction: 'v',
      children: [
        { type: 'leaf', pane: { id: 'top', content: { kind: 'dashboard' } } },
        { type: 'leaf', pane: { id: 'bot', content: { kind: 'dashboard' } } },
      ],
      sizes: [50, 50],
    }
    const { container } = render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    const root = container.firstChild as HTMLElement
    expect(root.className).toContain('h-full')
    expect(root.className).toContain('w-full')
    expect(root.className).not.toContain('flex-1')
  })

  it('renders nested splits', () => {
    registerModule({
      id: 'dashboard-nested',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
    const layout: PaneLayout = {
      type: 'split', id: 's1', direction: 'v',
      children: [
        { type: 'leaf', pane: { id: 'top', content: { kind: 'dashboard' } } },
        { type: 'split', id: 's2', direction: 'h',
          children: [
            { type: 'leaf', pane: { id: 'bl', content: { kind: 'dashboard' } } },
            { type: 'leaf', pane: { id: 'br', content: { kind: 'dashboard' } } },
          ],
          sizes: [50, 50] },
      ],
      sizes: [50, 50],
    }
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('dash-top')).toBeTruthy()
    expect(screen.getByTestId('dash-bl')).toBeTruthy()
    expect(screen.getByTestId('dash-br')).toBeTruthy()
  })

  describe('disabled module fallback', () => {
    it('renders the actual component when the disableable module is enabled', () => {
      registerModule({
        id: 'feat-mod',
        name: 'Feat',
        disableable: true,
        panes: [{ kind: 'feat-pane', component: ({ pane }) => <div data-testid="real">real:{pane.id}</div> }],
      })
      const layout: PaneLayout = {
        type: 'leaf',
        pane: { id: 'p1', content: { kind: 'feat-pane' } as never },
      }
      render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
      expect(screen.getByTestId('real')).toBeTruthy()
    })

    it('renders DisabledModulePlaceholder when the module is disabled', () => {
      registerModule({
        id: 'feat-mod',
        name: 'Feat',
        disableable: true,
        panes: [{ kind: 'feat-pane', component: ({ pane }) => <div data-testid="real">real:{pane.id}</div> }],
      })
      useModuleEnabledStore.getState().setEnabled('feat-mod', false)
      const layout: PaneLayout = {
        type: 'leaf',
        pane: { id: 'p1', content: { kind: 'feat-pane' } as never },
      }
      render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
      expect(screen.queryByTestId('real')).toBeNull()
      expect(screen.getByRole('button', { name: /feat-mod/i })).toBeInTheDocument()
    })

    it('does not flip when the parent re-renders the leaf after a toggle (snapshot at mount)', async () => {
      const { act } = await import('react')
      registerModule({
        id: 'feat-mod',
        name: 'Feat',
        disableable: true,
        panes: [{ kind: 'feat-pane', component: ({ pane }) => <div data-testid="real">real:{pane.id}</div> }],
      })
      const layout: PaneLayout = {
        type: 'leaf',
        pane: { id: 'p1', content: { kind: 'feat-pane' } as never },
      }

      const rendered: RenderResult = render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
      expect(screen.getByTestId('real')).toBeInTheDocument()

      // User toggles editor off in the Switchboard.
      await act(async () => {
        useModuleEnabledStore.getState().setEnabled('feat-mod', false)
      })

      // Parent re-renders the leaf for an unrelated reason (active-tab focus,
      // showHeader flip, layout-tree swap). The leaf must keep rendering the
      // real component because the enable map was snapshotted at mount.
      rendered.rerender(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={false} />)
      expect(screen.getByTestId('real')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /feat-mod/i })).toBeNull()

      rendered.rerender(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} showHeader />)
      expect(screen.getByTestId('real')).toBeInTheDocument()
    })

    it('does not flip post-mount when the store toggles enabled→disabled (reload required by SPEC contract)', async () => {
      const { act } = await import('react')
      registerModule({
        id: 'feat-mod',
        name: 'Feat',
        disableable: true,
        panes: [{ kind: 'feat-pane', component: ({ pane }) => <div data-testid="real">real:{pane.id}</div> }],
      })
      const layout: PaneLayout = {
        type: 'leaf',
        pane: { id: 'p1', content: { kind: 'feat-pane' } as never },
      }
      render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
      expect(screen.getByTestId('real')).toBeInTheDocument()

      await act(async () => {
        useModuleEnabledStore.getState().setEnabled('feat-mod', false)
      })

      // The pane must keep rendering the real component until a manual reload
      // re-runs registerBuiltinModules(). This matches DisabledModulePlaceholder's
      // "Reload the page after enabling" / 「啟用後請手動重載頁面」 hint and
      // the file-opener / new-tab registries that only reconcile at bootstrap.
      expect(screen.getByTestId('real')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /feat-mod/i })).toBeNull()
    })

    it('renders the module-supplied custom disabledComponent when present', () => {
      const Custom = ({ moduleId, paneKind }: { moduleId: string; paneKind: string }) => (
        <div data-testid="custom-disabled">custom:{moduleId}:{paneKind}</div>
      )
      registerModule({
        id: 'custom-mod',
        name: 'Custom',
        disableable: true,
        panes: [{ kind: 'custom-pane', component: () => <div data-testid="real" /> }],
        disabledComponent: Custom,
      })
      useModuleEnabledStore.getState().setEnabled('custom-mod', false)
      const layout: PaneLayout = {
        type: 'leaf',
        pane: { id: 'p1', content: { kind: 'custom-pane' } as never },
      }
      render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
      expect(screen.getByTestId('custom-disabled').textContent).toBe('custom:custom-mod:custom-pane')
    })
  })

  // Compat regression: a grid-4-shaped layout (v-split of two h-splits, 4 leaves)
  // was previously special-cased. After removing that hardcoded path it must
  // still render correctly via the generic recursive split renderer — persisted
  // layouts keep the tree shape, not a pattern enum.
  const grid4Shape: PaneLayout = {
    type: 'split', id: 'outer', direction: 'v',
    children: [
      {
        type: 'split', id: 'top-row', direction: 'h',
        children: [
          { type: 'leaf', pane: { id: 'tl', content: { kind: 'dashboard' } } },
          { type: 'leaf', pane: { id: 'tr', content: { kind: 'dashboard' } } },
        ],
        sizes: [50, 50],
      },
      {
        type: 'split', id: 'bot-row', direction: 'h',
        children: [
          { type: 'leaf', pane: { id: 'bl', content: { kind: 'dashboard' } } },
          { type: 'leaf', pane: { id: 'br', content: { kind: 'dashboard' } } },
        ],
        sizes: [50, 50],
      },
    ],
    sizes: [50, 50],
  }

  it('renders a grid-4-shaped layout via the generic recursive renderer (compat regression)', () => {
    registerModule({
      id: 'dashboard-grid4',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
    render(<PaneLayoutRenderer layout={grid4Shape} tabId="t1" isActive={true} />)
    // All 4 pane leaf areas must be rendered
    expect(screen.getByTestId('dash-tl').textContent).toBe('tl')
    expect(screen.getByTestId('dash-tr').textContent).toBe('tr')
    expect(screen.getByTestId('dash-bl').textContent).toBe('bl')
    expect(screen.getByTestId('dash-br').textContent).toBe('br')
  })

  it('renders a grid-4-shaped layout after splitting a cell — no grid special-case (F2 regression)', () => {
    registerModule({
      id: 'dashboard-grid4-split',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
    const tab: Tab = { id: 't1', pinned: false, locked: false, createdAt: 0, layout: grid4Shape }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1', visitHistory: [] })
    // Split one grid cell → the outer v-split still holds two h-splits, but the
    // top-left "cell" is now itself a nested split. The old isGrid4 special-case
    // only checked the root/children, so this would have mis-triggered the
    // hardcoded linked-resize grid path. With the special-case removed, the tree
    // must render purely via generic recursion (5 leaves, no crash).
    useTabStore.getState().splitPaneBlank('t1', 'tl', 'v')
    const layout = useTabStore.getState().tabs['t1'].layout
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    // The original tl content survives the split and all sibling cells still render.
    expect(screen.getByTestId('dash-tl')).toBeTruthy()
    expect(screen.getByTestId('dash-tr')).toBeTruthy()
    expect(screen.getByTestId('dash-bl')).toBeTruthy()
    expect(screen.getByTestId('dash-br')).toBeTruthy()
    // The split introduced one extra leaf (a blank new-tab pane) → 5 leaves total.
    expect(countLeaves(layout)).toBe(5)
  })
})

describe('PaneLayoutRenderer — the pane focus record (shell cleanup P5)', () => {
  beforeEach(() => {
    usePaneFocusStore.setState({ recent: {} })
    registerModule({
      id: 'dashboard',
      name: 'Dashboard',
      panes: [{
        kind: 'dashboard',
        component: ({ pane }) => (
          <div data-testid={`dash-${pane.id}`}><button data-testid={`btn-${pane.id}`}>{pane.id}</button></div>
        ),
      }],
    })
  })
  const splitLR: PaneLayout = {
    type: 'split', id: 's1', direction: 'h',
    children: [
      { type: 'leaf', pane: { id: 'left', content: { kind: 'dashboard' } } },
      { type: 'leaf', pane: { id: 'right', content: { kind: 'dashboard' } } },
    ],
    sizes: [50, 50],
  }
  function seed(layout: PaneLayout) {
    const tab: Tab = { id: 't1', pinned: false, locked: false, createdAt: 0, layout }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1', visitHistory: [] })
  }

  it('a pointerdown in the right leaf of a split records it first', () => {
    seed(splitLR)
    render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
    fireEvent.pointerDown(screen.getByTestId('dash-left'))
    fireEvent.pointerDown(screen.getByTestId('btn-right'))
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['right', 'left'])
  })

  it('a focus event inside a leaf records it (keyboard focus, not only clicks)', () => {
    seed(splitLR)
    render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
    act(() => screen.getByTestId('btn-right').focus())
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['right'])
    act(() => screen.getByTestId('btn-left').focus())
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['left', 'right'])
  })

  it('the no-header single leaf records too', () => {
    const single: PaneLayout = { type: 'leaf', pane: { id: 'only', content: { kind: 'dashboard' } } }
    seed(single)
    render(<PaneLayoutRenderer layout={single} tabId="t1" isActive={true} />)
    fireEvent.pointerDown(screen.getByTestId('dash-only'))
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['only'])
  })

  it('a pointerdown in a nested leaf records only that leaf, not its ancestors\' siblings', () => {
    const nested: PaneLayout = {
      type: 'split', id: 's1', direction: 'h',
      children: [
        { type: 'leaf', pane: { id: 'a', content: { kind: 'dashboard' } } },
        {
          type: 'split', id: 's2', direction: 'v',
          children: [
            { type: 'leaf', pane: { id: 'b', content: { kind: 'dashboard' } } },
            { type: 'leaf', pane: { id: 'c', content: { kind: 'dashboard' } } },
          ],
          sizes: [50, 50],
        },
      ],
      sizes: [50, 50],
    }
    seed(nested)
    render(<PaneLayoutRenderer layout={nested} tabId="t1" isActive={true} />)
    fireEvent.pointerDown(screen.getByTestId('btn-c'))
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['c'])
  })

  describe('isFocusTarget (T5.3)', () => {
    const renders: Record<string, number> = {}
    beforeEach(() => {
      for (const k of Object.keys(renders)) delete renders[k]
      clearModuleRegistry()
      registerModule({
        id: 'dashboard',
        name: 'Dashboard',
        panes: [{
          kind: 'dashboard',
          component: ({ pane, isFocusTarget }) => {
            renders[pane.id] = (renders[pane.id] ?? 0) + 1
            return <div data-testid={`dash-${pane.id}`} data-focus-target={String(isFocusTarget)} />
          },
        }],
      })
    })
    const target = (id: string) => screen.getByTestId(`dash-${id}`).getAttribute('data-focus-target')

    it('no record → the primary pane is the target, the other is not', () => {
      seed(splitLR)
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
      expect(target('left')).toBe('true')
      expect(target('right')).toBe('false')
    })

    it('after touching the right pane, the right renderer gets true and the left false', () => {
      seed(splitLR)
      usePaneFocusStore.getState().touch('t1', 'right')
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
      expect(target('right')).toBe('true')
      expect(target('left')).toBe('false')
    })

    it('follows the record live: a pointerdown in the other pane moves the target', () => {
      seed(splitLR)
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
      fireEvent.pointerDown(screen.getByTestId('dash-right'))
      expect(target('right')).toBe('true')
      expect(target('left')).toBe('false')
    })

    it('does not include isActive: an inactive tab still names its target', () => {
      seed(splitLR)
      usePaneFocusStore.getState().touch('t1', 'right')
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={false} />)
      expect(target('right')).toBe('true')
      expect(target('left')).toBe('false')
    })

    it('a recorded pane that left the layout → the primary pane again', () => {
      seed(splitLR)
      usePaneFocusStore.getState().touch('t1', 'gone')
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
      expect(target('left')).toBe('true')
    })

    it('a single leaf is its own target', () => {
      const single: PaneLayout = { type: 'leaf', pane: { id: 'only', content: { kind: 'dashboard' } } }
      seed(single)
      render(<PaneLayoutRenderer layout={single} tabId="t1" isActive={true} />)
      expect(target('only')).toBe('true')
    })

    it('a touch on another tab does not re-render this tab\'s panes', () => {
      seed(splitLR)
      render(<PaneLayoutRenderer layout={splitLR} tabId="t1" isActive={true} />)
      const before = { ...renders }
      act(() => usePaneFocusStore.getState().touch('t2', 'elsewhere'))
      expect(renders).toEqual(before)
    })
  })
})

describe('PaneLayoutRenderer context menu', () => {
  function registerDash() {
    registerModule({
      id: 'dashboard',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
  }
  function registerEditor() {
    registerModule({
      id: 'editor',
      name: 'Editor',
      panes: [{ kind: 'editor', component: ({ pane }) => <div data-testid={`ed-${pane.id}`}>{pane.id}</div> }],
    })
  }
  function seedTab(layout: PaneLayout): Tab {
    const tab: Tab = { id: 't1', pinned: false, locked: false, createdAt: 0, layout }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1', visitHistory: [] })
    return tab
  }
  const singleLeaf: PaneLayout = { type: 'leaf', pane: { id: 'p1', content: { kind: 'dashboard' } } }
  const splitLeaves: PaneLayout = {
    type: 'split', id: 's1', direction: 'h',
    children: [
      { type: 'leaf', pane: { id: 'p1', content: { kind: 'dashboard' } } },
      { type: 'leaf', pane: { id: 'p2', content: { kind: 'dashboard' } } },
    ],
    sizes: [50, 50],
  }

  it('opens the pane menu and prevents default on a non-editor right-click', () => {
    registerDash()
    seedTab(singleLeaf)
    render(<PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />)
    const wrapper = screen.getByTestId('dash-p1').parentElement!
    const ev = createEvent.contextMenu(wrapper, { clientX: 50, clientY: 60 })
    fireEvent(wrapper, ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(screen.getByText('Split Horizontal')).toBeInTheDocument()
  })

  it('does NOT intercept a right-click on an editor leaf (keeps Monaco native menu)', () => {
    registerEditor()
    const layout: PaneLayout = { type: 'leaf', pane: { id: 'p1', content: { kind: 'editor', source: { type: 'inapp' }, filePath: '/a.md' } } }
    seedTab(layout)
    render(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    const wrapper = screen.getByTestId('ed-p1').parentElement!
    const ev = createEvent.contextMenu(wrapper)
    fireEvent(wrapper, ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByText('Split Horizontal')).not.toBeInTheDocument()
  })

  it('lets Shift+right-click through as an escape hatch (native menu)', () => {
    registerDash()
    seedTab(singleLeaf)
    render(<PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />)
    const wrapper = screen.getByTestId('dash-p1').parentElement!
    const ev = createEvent.contextMenu(wrapper, { shiftKey: true })
    fireEvent(wrapper, ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByText('Split Horizontal')).not.toBeInTheDocument()
  })

  it('stops propagation so a parent context-menu handler is not invoked', () => {
    registerDash()
    seedTab(singleLeaf)
    const parentSpy = vi.fn()
    render(
      <div onContextMenu={parentSpy}>
        <PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />
      </div>,
    )
    const wrapper = screen.getByTestId('dash-p1').parentElement!
    fireEvent.contextMenu(wrapper)
    expect(parentSpy).not.toHaveBeenCalled()
  })

  it('single-pane menu hides Close/Detach (canDetach false)', () => {
    registerDash()
    seedTab(singleLeaf)
    render(<PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    expect(screen.getByText('Split Horizontal')).toBeInTheDocument()
    expect(screen.queryByText('Close pane')).not.toBeInTheDocument()
    expect(screen.queryByText('Detach to tab')).not.toBeInTheDocument()
  })

  it('split-pane menu shows Close/Detach (canDetach true)', () => {
    registerDash()
    seedTab(splitLeaves)
    render(<PaneLayoutRenderer layout={splitLeaves} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    expect(screen.getByText('Close pane')).toBeInTheDocument()
    expect(screen.getByText('Detach to tab')).toBeInTheDocument()
  })

  it('wires split-h to splitPaneBlank(tabId, paneId, "h")', () => {
    registerDash()
    seedTab(singleLeaf)
    const spy = vi.spyOn(useTabStore.getState(), 'splitPaneBlank').mockImplementation(() => {})
    render(<PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    fireEvent.click(screen.getByText('Split Horizontal'))
    expect(spy).toHaveBeenCalledWith('t1', 'p1', 'h')
  })

  it('wires split-v to splitPaneBlank(tabId, paneId, "v")', () => {
    registerDash()
    seedTab(singleLeaf)
    const spy = vi.spyOn(useTabStore.getState(), 'splitPaneBlank').mockImplementation(() => {})
    render(<PaneLayoutRenderer layout={singleLeaf} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    fireEvent.click(screen.getByText('Split Vertical'))
    expect(spy).toHaveBeenCalledWith('t1', 'p1', 'v')
  })

  it('wires close to closePane(tabId, paneId)', () => {
    registerDash()
    seedTab(splitLeaves)
    const spy = vi.spyOn(useTabStore.getState(), 'closePane').mockImplementation(() => {})
    render(<PaneLayoutRenderer layout={splitLeaves} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    fireEvent.click(screen.getByText('Close pane'))
    expect(spy).toHaveBeenCalledWith('t1', 'p1')
  })

  it('guards close when the tab collapsed to a single leaf while the menu was open (no closeTab escalation)', async () => {
    const { act } = await import('react')
    registerDash()
    seedTab(splitLeaves)
    const closeTabSpy = vi.spyOn(useTabStore.getState(), 'closeTab').mockImplementation(() => {})
    render(<PaneLayoutRenderer layout={splitLeaves} tabId="t1" isActive={true} />)
    // Menu opens on p1 while the tab is a 2-pane split (canDetach true, Close shown).
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    expect(screen.getByText('Close pane')).toBeInTheDocument()
    // Another path collapses the tab back to a single leaf (closes p2). The menu
    // stays open because this instance renders from the captured `layout` prop.
    await act(async () => {
      useTabStore.getState().closePane('t1', 'p2')
    })
    // Clicking Close now must be guarded: closePane on a single leaf would escalate
    // to closeTab and destroy the whole tab. The action-time guard blocks it.
    fireEvent.click(screen.getByText('Close pane'))
    expect(closeTabSpy).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs['t1']).toBeDefined()
  })

  it('detach reuses the PaneHeader onDetach flow: detachPane + insertTab + setActiveTab', () => {
    registerDash()
    seedTab(splitLeaves)
    useWorkspaceStore.setState({
      workspaces: [{ id: 'w1', name: 'W', tabs: ['t1'], activeTabId: 't1' }],
      activeWorkspaceId: 'w1',
    })
    const detachSpy = vi.spyOn(useTabStore.getState(), 'detachPane').mockReturnValue('new-tab-id')
    const insertSpy = vi.spyOn(useWorkspaceStore.getState(), 'insertTab').mockImplementation(() => {})
    const setActiveSpy = vi.spyOn(useTabStore.getState(), 'setActiveTab').mockImplementation(() => {})

    render(<PaneLayoutRenderer layout={splitLeaves} tabId="t1" isActive={true} />)
    fireEvent.contextMenu(screen.getByTestId('dash-p1').parentElement!)
    fireEvent.click(screen.getByText('Detach to tab'))

    expect(detachSpy).toHaveBeenCalledWith('t1', 'p1', 't1')
    expect(insertSpy).toHaveBeenCalledWith('new-tab-id', 'w1', 't1')
    expect(setActiveSpy).toHaveBeenCalledWith('new-tab-id')
  })
})

describe('PaneLayoutRenderer — Hand to nex (P-C.3b)', () => {
  const H = 'h1'
  const CODE = 'zk16vd'
  const tmux = (id: string, over: Partial<TmuxSessionContent> = {}): PaneLayout => ({
    type: 'leaf',
    pane: { id, content: { kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: 'purdex', tmuxInstance: 'inst-1', ...over } },
  })
  const dash = (id: string): PaneLayout => ({ type: 'leaf', pane: { id, content: { kind: 'dashboard' } } })
  function registerKinds() {
    registerModule({
      id: 'tmux',
      name: 'Tmux',
      panes: [{ kind: 'tmux-session', component: ({ pane }) => <div data-testid={`tmux-${pane.id}`}>{pane.id}</div> }],
    })
    registerModule({
      id: 'dashboard',
      name: 'Dashboard',
      panes: [{ kind: 'dashboard', component: ({ pane }) => <div data-testid={`dash-${pane.id}`}>{pane.id}</div> }],
    })
  }
  function seedTab(layout: PaneLayout) {
    const tab: Tab = { id: 't1', pinned: false, locked: false, createdAt: 0, layout }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1', visitHistory: [] })
  }
  function seedReady(ready = true) {
    useNexHostStore.setState({
      byHost: {
        [H]: {
          info: null,
          capabilities: { delegate: { resume_session_id: true }, sandbox_profiles: ready ? ['default', 'handoff'] : ['default'] } as never,
          phase: 'ready', error: null, fetchedAt: 0, generation: 1, fingerprint: 'f',
        },
      },
    })
  }
  const liveCc = () => useAgentStore.setState({ agentTypes: { [compositeKey(H, CODE)]: 'cc' } })
  const rightClick = (testId: string) => fireEvent.contextMenu(screen.getByTestId(testId).parentElement!)
  let ensure: ReturnType<typeof vi.fn>

  beforeEach(() => {
    registerKinds()
    mockedHandToNex.mockReset()
    ensure = vi.fn().mockResolvedValue(undefined)
    useNexHostStore.setState({ byHost: {}, ensure } as never)
    useAgentStore.setState({ agentTypes: {} })
    useSessionStore.setState({ sessions: {} })
    useUndoToast.setState({ toast: null })
    useShownHostsStore.setState({ ids: [H] }) // the host is shown (H2d-4: a hidden host's leaf is gated)
    useHandoffDialogStore.setState({ target: null })
  })

  /** The pane and the app-level dialog host (shell cleanup §9.4): the menu opens the store, the host renders it. */
  const renderWithHost = (layout: PaneLayout) => render(
    <>
      <PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />
      <HandoffDialogHost />
    </>,
  )

  it('shows "Hand to nex" when the live agent is cc and the host is ready', () => {
    seedTab(tmux('p1'))
    seedReady()
    liveCc()
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.getByText('Hand to nex')).toBeInTheDocument()
  })

  it('hides it when the live agent is codex', () => {
    seedTab(tmux('p1'))
    seedReady()
    useAgentStore.setState({ agentTypes: { [compositeKey(H, CODE)]: 'codex' } })
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.getByText('Split Horizontal')).toBeInTheDocument()
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
  })

  it('hides it when the host is not handoff-ready', () => {
    seedTab(tmux('p1'))
    seedReady(false)
    liveCc()
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
  })

  it('a non-session pane never shows it', () => {
    seedTab(dash('p1'))
    seedReady()
    render(<PaneLayoutRenderer layout={dash('p1')} tabId="t1" isActive={true} />)
    rightClick('dash-p1')
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
  })

  it('reacts to the agent store: the item appears once the daemon reports cc', async () => {
    const { act } = await import('react')
    seedTab(tmux('p1'))
    seedReady()
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
    await act(async () => { liveCc() })
    expect(screen.getByText('Hand to nex')).toBeInTheDocument()
  })

  it('calls ensure(hostId) for a tmux-session leaf, not for other kinds', () => {
    seedTab(tmux('p1'))
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    expect(ensure).toHaveBeenCalledWith(H)
    ensure.mockClear()
    cleanup()
    render(<PaneLayoutRenderer layout={dash('p1')} tabId="t1" isActive={true} />)
    expect(ensure).not.toHaveBeenCalled()
  })

  it('offers it on the SECONDARY leaf of a split and the dialog hands off that pane', async () => {
    const split: PaneLayout = {
      type: 'split', id: 's1', direction: 'h',
      children: [
        dash('p1'),
        tmux('p2', { rebuild: { sessionName: 'purdex', tmuxInstance: 'inst-1', agent: { type: 'cc', updatedAt: 1 }, capturedAt: 1 } }),
      ],
      sizes: [50, 50],
    }
    seedTab(split)
    seedReady()
    // fromTitle is looked up by (hostId, sessionCode), not by the tab's
    // primary pane, so it is recorded here too even though the tab's own
    // title ("Dashboard") describes the OTHER (primary) pane.
    useSessionStore.setState({ sessions: { [H]: [{ code: CODE, pane_title: 'fix-login' }] as never } })
    // The dialog hands off only on a host shown in the workbench (host ownership H2d-3).
    const { useShownHostsStore } = await import('../stores/useShownHostsStore')
    useShownHostsStore.setState({ ids: [H] })
    mockedHandToNex.mockResolvedValueOnce({ result: { execution_id: 'exc_1', state: 'running', session_id: 's', cwd: '/' }, swapped: true })
    const { act } = await import('react')
    renderWithHost(split)

    rightClick('dash-p1')
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })

    rightClick('tmux-p2')
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(useHandoffDialogStore.getState().target).toMatchObject({ tabId: 't1', paneId: 'p2', content: { sessionCode: CODE } })
    expect(useHandoffDialogStore.getState().target).not.toHaveProperty('mode')
    expect(screen.getByTestId('handoff-dialog')).toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByTestId('handoff-confirm')) })
    expect(mockedHandToNex).toHaveBeenCalledTimes(1)
    expect(mockedHandToNex).toHaveBeenCalledWith({
      hostId: H, sessionCode: CODE, tmuxInstance: 'inst-1', cachedName: 'purdex', tabId: 't1', paneId: 'p2', keepSession: true,
      fromTitle: 'fix-login',
    })
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
    expect(useUndoToast.getState().toast?.message).toBe('Handed to nex.')
  })

  it('Cancel closes the dialog without a request (rebuild record as the only cc source)', () => {
    // P-D.3b: the session row's relay id used to be the cc source here; the
    // daemon no longer sends it, so the rebuild record stands in.
    const recorded = tmux('p1', { rebuild: { sessionName: 'purdex', tmuxInstance: 'inst-1', agent: { type: 'cc', updatedAt: 1 }, capturedAt: 1 } })
    seedTab(recorded)
    seedReady()
    renderWithHost(recorded)
    rightClick('tmux-p1')
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(screen.getByTestId('handoff-dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('handoff-cancel'))
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
    expect(useHandoffDialogStore.getState().target).toBeNull()
    expect(mockedHandToNex).not.toHaveBeenCalled()
  })

  // P6 re-review: the real SessionEnd clears the live type and marks the cc record exited — the record alone must not
  // keep offering the item.
  it('no longer offers it after Claude Code exits on a pane whose rebuild record says cc', async () => {
    const recorded = tmux('p1', {
      rebuild: { sessionName: 'purdex', tmuxInstance: 'inst-1', agent: { type: 'cc', sessionId: 'S1', frameId: 'F1', updatedAt: 1 }, capturedAt: 1 },
    })
    seedTab(recorded)
    seedReady()
    liveCc()
    const { act } = await import('react')
    const { rerender } = render(<PaneLayoutRenderer layout={recorded} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.getByText('Hand to nex')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => {
      useAgentStore.getState().handleNormalizedEvent(H, CODE, {
        agent_type: 'cc', status: 'clear', raw_event_name: 'PdxSessionEnd', broadcast_ts: 1, subagents: [],
        detail: { pdx_exit: { agent_type: 'cc', session_id: 'S1', tmux_pane_id: '%1', tmux_instance: 'inst-1', frame_id: 'F1', reason: 'session-end', at: 7_000 } },
      })
    })
    // The leaf renders the layout its tab hands it: the store's, now carrying the exit.
    const layout = useTabStore.getState().tabs['t1'].layout
    expect(layout.type === 'leaf' && layout.pane.content.kind === 'tmux-session' && layout.pane.content.rebuild?.agentExited)
      .toEqual({ at: 7_000, reason: 'session-end' })
    rerender(<PaneLayoutRenderer layout={layout} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.getByText('Split Horizontal')).toBeInTheDocument()
    expect(screen.queryByText('Hand to nex')).not.toBeInTheDocument()
  })

  it('hiding the host closes an open handoff dialog (the pane is gated; nothing is sent)', async () => {
    const recorded = tmux('p1', { rebuild: { sessionName: 'purdex', tmuxInstance: 'inst-1', agent: { type: 'cc', updatedAt: 1 }, capturedAt: 1 } })
    seedTab(recorded)
    seedReady()
    const { act } = await import('react')
    renderWithHost(recorded)
    rightClick('tmux-p1')
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(screen.getByTestId('handoff-dialog')).toBeInTheDocument()
    await act(async () => { useShownHostsStore.setState({ ids: [] }) })
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
    expect(mockedHandToNex).not.toHaveBeenCalled()
    // Shown again: the dialog does not come back by itself.
    await act(async () => { useShownHostsStore.setState({ ids: [H] }) })
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
  })

  it('does not open the dialog when the pane left the live layout while the menu was open', async () => {
    const split: PaneLayout = {
      type: 'split', id: 's1', direction: 'h',
      children: [tmux('p1'), dash('p2')],
      sizes: [50, 50],
    }
    seedTab(split)
    seedReady()
    liveCc()
    const { act } = await import('react')
    render(<PaneLayoutRenderer layout={split} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    expect(screen.getByText('Hand to nex')).toBeInTheDocument()
    // Collapse the tab to the other leaf behind the open menu (setState rather
    // than closePane: an earlier test in this file leaves closePane spied).
    await act(async () => { useTabStore.getState().setTabLayout('t1', dash('p2')) })
    expect(useTabStore.getState().tabs['t1'].layout).toEqual(dash('p2'))
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(useHandoffDialogStore.getState().target).toBeNull()
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
  })

  it('opens the dialog with the pane\'s LIVE content, not the one the leaf rendered', () => {
    // The tab store already holds a renamed session behind the rendered layout prop.
    seedTab(tmux('p1', { cachedName: 'renamed' }))
    seedReady()
    liveCc()
    renderWithHost(tmux('p1'))
    rightClick('tmux-p1')
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(useHandoffDialogStore.getState().target).toEqual({
      tabId: 't1', paneId: 'p1',
      content: { kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: 'renamed', tmuxInstance: 'inst-1' },
    })
  })

  it('the leaf itself renders no dialog: only the app-level host does', () => {
    seedTab(tmux('p1'))
    seedReady()
    liveCc()
    render(<PaneLayoutRenderer layout={tmux('p1')} tabId="t1" isActive={true} />)
    rightClick('tmux-p1')
    fireEvent.click(screen.getByText('Hand to nex'))
    expect(useHandoffDialogStore.getState().target?.paneId).toBe('p1')
    expect(screen.queryByTestId('handoff-dialog')).not.toBeInTheDocument()
  })
})

describe('PaneLayoutRenderer — the pane gate: a pane on a hidden host (host ownership H2d-4, §0.21)', () => {
  const M = 'hm' // mlab: a local host, no daemonId
  const X = 'hx' // air26: a local host with a daemonId
  const X_WIRE = syncIdOfSync('air-lab:26aaaa')
  const FAR = syncIdOfSync('nowhere:000000') // a daemon this device has no host for
  const host = (id: string, over: object = {}) => ({ id, name: id, ip: '10.0.0.1', port: 7860, order: 0, ...over })
  const tmuxC = (hostId: string, over: Partial<TmuxSessionContent> = {}): PaneContent =>
    ({ kind: 'tmux-session', hostId, sessionCode: 'c1', mode: 'terminal', cachedName: 'n', tmuxInstance: 'i1', ...over })
  const execC = (hostRef?: string): PaneContent =>
    ({ kind: 'execution', executionId: 'ex1', ...(hostRef === undefined ? {} : { host: hostRef }) })
  const leaf = (id: string, content: PaneContent): PaneLayout => ({ type: 'leaf', pane: { id, content } })
  const split = (a: PaneLayout, b: PaneLayout): PaneLayout =>
    ({ type: 'split', id: 's1', direction: 'h', children: [a, b], sizes: [50, 50] })
  const HIDDEN_TEXT = 'This host is turned off in this workbench'

  const mounts = { tmux: [] as Pane[], exec: [] as Pane[], editor: 0 }
  const unmounts = { tmux: [] as string[] }
  const lease: { api: ExecutionLeaseApi | null } = { api: null }
  let ensure: ReturnType<typeof vi.fn>

  // The tmux renderer is the REAL SessionPaneContent (probe effect, terminated branch, MissingHostPane, ticket),
  // wrapped to count mounts. The execution renderer holds the REAL `useExecutionLease`.
  function TmuxProbe({ pane, isActive }: { pane: Pane; isActive: boolean }) {
    useEffect(() => {
      mounts.tmux.push(pane)
      return () => { unmounts.tmux.push(pane.id) }
    }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid={`tmux-${pane.id}`}><SessionPaneContent pane={pane} isActive={isActive} /></div>
  }
  function ExecProbe({ pane }: { pane: Pane }) {
    const c = pane.content as ExecutionContent
    const hostId = c.host || useHostStore.getState().hostOrder[0]
    lease.api = useExecutionLease(hostId, c.executionId)
    useEffect(() => { mounts.exec.push(pane) }, []) // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid={`exec-${pane.id}`} />
  }
  function EditorProbe({ pane }: { pane: Pane }) {
    useEffect(() => { mounts.editor++ }, [])
    return <div data-testid={`ed-${pane.id}`} />
  }

  function seedTab(layout: PaneLayout): void {
    const tab: Tab = { id: 't1', pinned: false, locked: false, createdAt: 0, layout }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1', visitHistory: [] })
  }
  function show(ids: string[]): void {
    act(() => { useShownHostsStore.setState({ ids }) })
  }

  beforeEach(() => {
    // An earlier suite spies on the stores' actions (setActiveTab, insertTab) and `setState` copies the spies along.
    useTabStore.setState({ ...useTabStore.getInitialState(), tabs: {}, tabOrder: [], activeTabId: null })
    useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), workspaces: [], activeWorkspaceId: null })
    mounts.tmux = []; mounts.exec = []; mounts.editor = 0; unmounts.tmux = []; lease.api = null
    registerModule({ id: 'tmux', name: 'Tmux', panes: [{ kind: 'tmux-session', component: TmuxProbe }] })
    registerModule({ id: 'exec', name: 'Exec', panes: [{ kind: 'execution', component: ExecProbe }] })
    registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorProbe }] })
    useHostStore.setState({
      hosts: { [X]: host(X, { daemonId: 'air-lab:26aaaa' }), [M]: host(M, { order: 1 }) },
      hostOrder: [X, M],
      activeHostId: M,
      runtime: { [X]: { status: 'connected', attachReady: true }, [M]: { status: 'connected', attachReady: true } },
    })
    useShownHostsStore.setState({ ids: [M] }) // mlab shown, air26 hidden
    useAgentStore.setState({ agentTypes: {} })
    ensure = vi.fn().mockResolvedValue(undefined)
    useNexHostStore.setState({ byHost: {}, ensure } as never)
    useExecutionStore.setState({ executions: {} } as never)
    vi.mocked(fetchWsTicket).mockClear()
    vi.mocked(attachControl).mockReset().mockResolvedValue({ mode: 'control', lease_id: 'ls_new', expires_at: Date.now() + 30_000 })
    vi.mocked(renewLease).mockReset().mockResolvedValue({ mode: 'control', lease_id: 'ls_1', expires_at: Date.now() + 30_000 })
    vi.mocked(releaseLease).mockReset().mockResolvedValue(undefined)
  })

  it('a tmux leaf on hidden X → the placeholder; no renderer, no ticket, no nex ensure, no "Hand to nex"', () => {
    const l = leaf('p1', tmuxC(X))
    seedTab(l)
    useAgentStore.setState({ agentTypes: { [compositeKey(X, 'c1')]: 'cc' } })
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(screen.queryByTestId('tmux-p1')).toBeNull()
    expect(mounts.tmux).toHaveLength(0)
    expect(fetchWsTicket).not.toHaveBeenCalled()
    expect(ensure).not.toHaveBeenCalled()
    fireEvent.contextMenu(screen.getByText(HIDDEN_TEXT))
    expect(screen.queryByText('Hand to nex')).toBeNull()
  })

  it('X shown → the tmux renderer as today (ticket fetched, ensure called)', () => {
    show([M, X_WIRE])
    const l = leaf('p1', tmuxC(X))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.queryByText(HIDDEN_TEXT)).toBeNull()
    expect(screen.getByTestId('terminal-view')).toBeInTheDocument()
    expect(fetchWsTicket).toHaveBeenCalledWith(X)
    expect(ensure).toHaveBeenCalledWith(X)
  })

  it('a terminated tmux leaf on hidden X → the placeholder, no Rebuild, no session picker; shown → the terminated pane', () => {
    const l = leaf('p1', tmuxC(X, { terminated: 'session-closed' }))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(screen.queryByText('Rebuild')).toBeNull()
    expect(screen.queryByTestId('session-picker')).toBeNull()
    show([X_WIRE])
    expect(screen.getByText('Rebuild')).toBeInTheDocument()
  })

  it('an execution leaf with host X → the placeholder, the execution renderer not mounted', () => {
    const l = leaf('p1', execC(X))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(mounts.exec).toHaveLength(0)
  })

  it('a HOSTLESS execution leaf with hostOrder[0] = X → the placeholder; X shown → the renderer', () => {
    const l = leaf('p1', execC())
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(mounts.exec).toHaveLength(0)
    show([X_WIRE])
    expect(screen.getByTestId('exec-p1')).toBeInTheDocument()
  })

  it('a pane on an unresolved d1_ ref: not listed → the placeholder; listed → MissingHostPane as today', () => {
    const l = leaf('p1', tmuxC(FAR))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(screen.queryByTestId('missing-host-pane')).toBeNull()
    show([M, FAR])
    expect(screen.queryByText(HIDDEN_TEXT)).toBeNull()
    expect(screen.getByTestId('missing-host-pane')).toBeInTheDocument()
    expect(fetchWsTicket).not.toHaveBeenCalled()
  })

  it('a daemon-source editor on hidden X renders normally (not host-bearing, §0.22)', () => {
    const l = leaf('p1', { kind: 'editor', source: { type: 'daemon', hostId: X }, filePath: '/a.txt' })
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('ed-p1')).toBeInTheDocument()
    expect(mounts.editor).toBe(1)
    expect(screen.queryByText(HIDDEN_TEXT)).toBeNull()
  })

  it('the placeholder names the host and its link opens that host\'s Hosts page', () => {
    const l = leaf('p1', tmuxC(X))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('host-hidden-pane').textContent).toContain(X)
    fireEvent.click(screen.getByRole('button', { name: 'Open Hosts' }))
    const s = useTabStore.getState()
    const opened = s.tabs[s.activeTabId!]
    expect(opened.layout.type === 'leaf' && opened.layout.pane.content.kind).toBe('hosts')
    expect(useHostStore.getState().activeHostId).toBe(X)
  })

  it('in a split [mlab | X] only the X leaf is gated; the mlab renderer stays mounted through hide and show', () => {
    const l = split(leaf('pm', tmuxC(M)), leaf('px', tmuxC(X)))
    seedTab(l)
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(screen.getByTestId('tmux-pm')).toBeInTheDocument()
    expect(screen.queryByTestId('tmux-px')).toBeNull()
    expect(screen.getAllByText(HIDDEN_TEXT)).toHaveLength(1)
    show([M, X_WIRE])
    expect(screen.getByTestId('tmux-px')).toBeInTheDocument()
    show([M])
    expect(screen.queryByTestId('tmux-px')).toBeNull()
    expect(mounts.tmux.map((p) => p.id)).toEqual(['pm', 'px'])
    expect(unmounts.tmux).toEqual(['px']) // mlab never remounted
  })

  it('live: hiding X unmounts the renderer without a tab-store write; showing mounts it again with the SAME pane', () => {
    show([M, X_WIRE])
    const l = leaf('p1', tmuxC(X))
    seedTab(l)
    const tabsBefore = useTabStore.getState().tabs
    render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
    expect(mounts.tmux).toHaveLength(1)
    vi.mocked(fetchWsTicket).mockClear()
    act(() => { setHostShown(X, false) })
    expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
    expect(unmounts.tmux).toEqual(['p1'])
    expect(useTabStore.getState().tabs).toBe(tabsBefore)
    act(() => { setHostShown(X, true) })
    expect(screen.queryByText(HIDDEN_TEXT)).toBeNull()
    expect(mounts.tmux).toHaveLength(2)
    expect(mounts.tmux[1]).toBe(mounts.tmux[0]) // same pane object: same id, same content
    expect(mounts.tmux[1].id).toBe('p1')
    expect(fetchWsTicket).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs).toBe(tabsBefore)
  })

  describe('the execution lease, for real', () => {
    const E = 'ex1'
    const mountExec = () => {
      show([M, X_WIRE])
      const l = leaf('p1', execC(X))
      seedTab(l)
      render(<PaneLayoutRenderer layout={l} tabId="t1" isActive={true} />)
      expect(mounts.exec).toHaveLength(1)
    }

    it('lease held → hiding X releases it exactly once (X, the execution, the lease id)', async () => {
      mountExec()
      act(() => { useExecutionStore.getState().setLease(X, E, { leaseId: 'ls_1', expiresAt: Date.now() + 60_000 }) })
      await act(async () => { setHostShown(X, false) })
      expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
      expect(releaseLease).toHaveBeenCalledTimes(1)
      expect(releaseLease).toHaveBeenCalledWith(X, E, 'ls_1')
    })

    it('no lease held → hiding X releases nothing', async () => {
      mountExec()
      await act(async () => { setHostShown(X, false) })
      expect(releaseLease).not.toHaveBeenCalled()
    })

    it('releaseLease rejecting → the placeholder still renders, nothing unhandled', async () => {
      vi.mocked(releaseLease).mockRejectedValue(new Error('offline'))
      mountExec()
      act(() => { useExecutionStore.getState().setLease(X, E, { leaseId: 'ls_1', expiresAt: Date.now() + 60_000 }) })
      await act(async () => { setHostShown(X, false) })
      expect(screen.getByText(HIDDEN_TEXT)).toBeInTheDocument()
      expect(releaseLease).toHaveBeenCalledTimes(1)
    })

    it('while hidden nothing attaches; after show the lease stays lazy until ensureLease()', async () => {
      mountExec()
      await act(async () => { setHostShown(X, false) })
      expect(attachControl).not.toHaveBeenCalled()
      await act(async () => { setHostShown(X, true) })
      expect(mounts.exec).toHaveLength(2)
      expect(attachControl).not.toHaveBeenCalled()
      await act(async () => { await lease.api!.ensureLease() })
      expect(attachControl).toHaveBeenCalledTimes(1)
      expect(attachControl).toHaveBeenCalledWith(X, E)
    })
  })
})
