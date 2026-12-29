// A pane that moves to another tmux session never mounts the file tree of the old one (#4290): the real SessionPaneContent and
// FileTreePane, with every mount's session code and every `treeList` request recorded.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { StrictMode, useEffect } from 'react'
import { render, screen, cleanup, act } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { clearAllSendQueues } from '../lib/conversations/send-queue'
import { clearAllPanels, conversationBinding, openPanel, readPanel } from '../lib/conversations/panel-memory'
import { forgetTreeMemory } from '../lib/file-tree-memory'
import { emptyDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { sessionBinding, useSessionViewStore } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { noteReconciledSessions, runRevivePass } from '../lib/rebuild/revive'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { Session } from '../lib/host-api'
import type { PaneConversation } from '../hooks/useConversationOfPane'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
const seen = vi.hoisted(() => ({ mounted: [] as string[], asked: [] as string[] }))
/** What the daemon lists: the session's directory now. */
const disk = vi.hoisted(() => ({ root: '/r' }))
/** Every render of the terminal view: for which session, and whether its layer was the one on show. */
const terminal = vi.hoisted(() => ({ renders: [] as { code: string; shown: boolean }[] }))
vi.mock('../lib/conversations/sidebar-tabs', () => ({ useSidebarTabIds: () => [] }))
vi.mock('../hooks/useConversationOfPane', () => ({ useConversationOfPane: () => conv.value }))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
vi.mock('./TerminalView', () => ({
  default: ({ sessionCode, visible }: { sessionCode: string; visible: boolean }) => {
    terminal.renders.push({ code: sessionCode, shown: visible })
    return <div data-testid="terminal-view" />
  },
}))
vi.mock('./file-tree/FileTreePane', async (orig) => {
  const real = await orig<typeof import('./file-tree/FileTreePane')>()
  return { ...real, FileTreePane: (p: React.ComponentProps<typeof real.FileTreePane>) => {
    useEffect(() => { seen.mounted.push(p.sessionCode) }, [p.sessionCode])
    return <real.FileTreePane {...p} />
  } }
})
vi.mock('../lib/fs-tree-api', async (orig) => ({
  ...(await orig<typeof import('../lib/fs-tree-api')>()),
  treeList: vi.fn(async (_host: string, code: string) => { seen.asked.push(code); return { entries: [], truncated: false, root: disk.root } }),
}))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./git-review/ChangesPanel', () => ({ ChangesPanel: () => <div /> }))
vi.mock('./deck/SessionInput', () => ({ SessionInput: () => <div data-testid="input-footer" /> }))

const H = 'host-1'
const OLD = 'old001'
const NEW = 'new002'
const TAB = 't-session'
const first = createTab({ kind: 'tmux-session', hostId: H, sessionCode: OLD, mode: 'terminal', cachedName: OLD, tmuxInstance: 'i' })
const { pane } = first.layout as { pane: { id: string; content: object } }
const PANE = pane.id
const tabOn = (sessionCode: string) =>
  ({ ...first, id: TAB, layout: { type: 'leaf', pane: { id: PANE, content: { ...pane.content, sessionCode } } } }) as unknown as Tab
// One message: the chat draws no panel beside an empty conversation.
const doc = { ...emptyDoc(), turns: [{ id: 't0', index: 0, started_at: 1, outcome: 'done' as const, items: [{ type: 'user' as const, id: 'u', at: 1, index: 0, text: 'hi', source: 'human' as const }] }] }
const ready = (sessionId: string): PaneConversation => ({
  state: 'ready', hostId: H, sessionId,
  entry: { doc, status: 'live', reason: '', paging: false, subagents: {} },
})
const openOldFiles = () => act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'files', hostId: H, sessionCode: OLD }, { keepBack: true }))
const ui = (code: string, strict = false) => {
  const tab = tabOn(code)
  const content = <TabContent activeTab={tab} allTabs={[tab]} />
  return strict ? <StrictMode>{content}</StrictMode> : content
}

const VIEWS = ['terminal', 'deck', 'chat'] as const
const setView = (v: (typeof VIEWS)[number], code = OLD) => act(() => useSessionViewStore.getState().setView(TAB, PANE, sessionBinding(H, code), v))
/** The view on the screen, read from the DOM and not from the store. */
const viewOnShow = () => (screen.queryByTestId('session-view-deck') ? 'deck' : screen.queryByTestId('session-view-chat') ? 'chat' : 'terminal')

afterEach(() => { vi.restoreAllMocks() })
beforeEach(() => {
  cleanup()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  clearAllPanels(); clearAllDrafts(); clearAllSendQueues(); forgetTreeMemory(PANE)
  conv.value = ready('s1')
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['fs.tree.v1', 'git.file.v1'] } } } as never)
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [TAB]: tabOn(OLD) }, tabOrder: [TAB], activeTabId: TAB, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
  seen.mounted.length = 0
  seen.asked.length = 0
  disk.root = '/r'
})

/** `next`: the conversation after the move — not read yet, another one, or the same one (a rebuild). Opens the old session's tree, moves the pane to the new session, and returns what was mounted and asked after the move. */
async function moveWithTreeOpen(view: (typeof VIEWS)[number], next: 'loading' | 'ready' | 'same', memory: 'kept' | 'dropped', strict = false) {
  setView(view)
  let r!: ReturnType<typeof render>
  await act(async () => { r = render(ui(OLD, strict)) })
  openOldFiles()
  await act(async () => {})
  // The case starts where its name says, with the old tree mounted: one record per pane holds the view, so writing the new
  // session's view up front would silently start every case in the terminal.
  expect(viewOnShow()).toBe(view)
  expect(new Set(seen.mounted)).toEqual(new Set([OLD]))
  expect(new Set(seen.asked)).toEqual(new Set([OLD]))
  seen.mounted.length = 0
  seen.asked.length = 0
  terminal.renders.length = 0
  // With its memory dropped, a mounted tree also asks the daemon.
  if (memory === 'dropped') act(() => forgetTreeMemory(PANE))
  conv.value = next === 'loading' ? { state: 'loading' } : ready(next === 'same' ? 's1' : 's2')
  await act(async () => { r.rerender(ui(NEW, strict)) })
  // Red here means that guarding the terminal layer alone is not enough: the first render after the move was not the terminal's.
  expect(terminal.renders.find((x) => x.code === NEW)).toEqual({ code: NEW, shown: true })
  expect(viewOnShow()).toBe('terminal')
  return { ...seen, panel: readPanel(PANE) }
}
const NOTHING = { mounted: [], asked: [], panel: undefined }

describe('a file tree left open for another tmux session', () => {
  it.each(VIEWS.flatMap((v) => (['loading', 'ready', 'same'] as const).flatMap((n) => (['kept', 'dropped'] as const).map((m) => [v, n, m] as const))))(
    'the pane moves, %s view, conversation %s, tree memory %s: the old tree is neither mounted nor asked for', async (v, next, memory) => {
      expect(await moveWithTreeOpen(v, next, memory)).toEqual(NOTHING)
    })

  it('left behind the changes panel: moving the pane drops the way back to it', async () => {
    setView('deck')
    let r!: ReturnType<typeof render>
    await act(async () => { r = render(ui(OLD)) })
    expect(viewOnShow()).toBe('deck')
    openOldFiles()
    act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'changes' }, { keepBack: true }))
    expect(readPanel(PANE)?.back).toMatchObject({ kind: 'files', sessionCode: OLD })
    await act(async () => { r.rerender(ui(NEW)) })
    expect(readPanel(PANE)).toMatchObject({ content: { kind: 'changes' }, back: undefined })
  })

  it('the same under StrictMode', async () => {
    expect(await moveWithTreeOpen('terminal', 'ready', 'dropped', true)).toEqual(NOTHING)
  })

  // SessionSplit draws the panel only once measured, so on a remount the close comes first: also
  // when the split rebinds the panel to another conversation. No `widthOverride` here: it would draw the panel in the first commit, which the App never does.
  it.each(VIEWS.flatMap((v) => (['s1', 's2'] as const).map((id) => [v, id] as const)))('the pane mounts again, %s view, on conversation %s (the panel is of s1): the old tree is neither mounted nor asked for', async (v, id) => {
    conv.value = ready(id)
    setView(v, NEW)
    openOldFiles()
    await act(async () => { render(ui(NEW)) })
    expect(viewOnShow()).toBe(v)
    expect({ ...seen, panel: readPanel(PANE) }).toEqual(NOTHING)
  })
})

/** The pane as the App draws it: from the tab store, which the restart and the revive write. */
function LiveTab() {
  const tab = useTabStore((s) => s.tabs[TAB])
  return <TabContent activeTab={tab} allTabs={[tab]} />
}
const liveContent = () => {
  const { layout } = useTabStore.getState().tabs[TAB]
  if (layout.type !== 'leaf' || layout.pane.content.kind !== 'tmux-session') throw new Error('not a session pane')
  return layout.pane.content
}

describe('tmux restarts and the session made again under the same name gets the same code (#4304)', () => {
  it.each(VIEWS.flatMap((v) => (['same', 'other'] as const).map((n) => [v, n] as const)))('%s view, %s conversation: the tree of the old session is not on screen', async (v, next) => {
    disk.root = '/old-root'
    setView(v)
    await act(async () => { render(<LiveTab />) })
    openOldFiles()
    await act(async () => {})
    expect(viewOnShow()).toBe(v)
    expect(screen.queryAllByText('old-root')).not.toHaveLength(0)

    act(() => useTabStore.getState().markHostTerminated(H, 'tmux-restarted'))
    expect(liveContent()).toMatchObject({ terminated: 'tmux-restarted', sessionCode: OLD, tmuxInstance: 'i' })
    disk.root = '/new-root'
    conv.value = ready(next === 'same' ? 's1' : 's2')
    await act(async () => {
      noteReconciledSessions(H, [{ code: OLD, name: OLD, mode: 'terminal', cwd: '/new-root', tmux_instance: 'j' } as Session])
      runRevivePass(H)
    })
    expect(liveContent()).toMatchObject({ sessionCode: OLD, tmuxInstance: 'j' })
    expect(liveContent().terminated).toBeUndefined()
    expect(viewOnShow()).toBe(v)
    expect(screen.queryAllByText('old-root')).toHaveLength(0)
  })
})
