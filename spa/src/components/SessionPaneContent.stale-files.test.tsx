// A pane that moves to another tmux session never mounts the file tree of the old one (#4290): the real SessionPaneContent and
// FileTreePane, with every mount's session code and every `treeList` request recorded.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { StrictMode, useEffect } from 'react'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { clearAllSendQueues } from '../lib/conversations/send-queue'
import { clearAllPanels, closePanel, conversationBinding, openPanel, readPanel } from '../lib/conversations/panel-memory'
import { forgetTreeMemory, updateTreeMemory } from '../lib/file-tree-memory'
import { emptyDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { sessionBinding, useSessionViewStore } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { reconcileHostSessions } from '../lib/rebuild/reconcile-host'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { Session } from '../lib/host-api'
import type { PaneConversation } from '../hooks/useConversationOfPane'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
const seen = vi.hoisted(() => ({ mounted: [] as string[], asked: [] as string[], wrote: [] as string[], sentRoots: [] as string[], drawn: [] as string[] }))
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
    seen.drawn.push(p.tmuxInstance) // every render, also one that an effect takes back
    useEffect(() => { seen.mounted.push(p.sessionCode) }, [p.sessionCode])
    return <real.FileTreePane {...p} />
  } }
})
vi.mock('../lib/fs-tree-api', async (orig) => ({
  ...(await orig<typeof import('../lib/fs-tree-api')>()),
  treeList: vi.fn(async (_host: string, code: string) => { seen.asked.push(code); return { entries: [{ name: 'a.ts', isDir: false, isSymlink: false, size: 1, mtime: 0 }], truncated: false, root: disk.root } }),
  treeDelete: vi.fn(async (_host: string, _code: string, req: { expectedRoot: string }) => { seen.wrote.push('delete'); seen.sentRoots.push(req.expectedRoot) }),
  treeRename: vi.fn(async (_host: string, _code: string, req: { expectedRoot: string }) => { seen.wrote.push('rename'); seen.sentRoots.push(req.expectedRoot) }),
  treeCreate: vi.fn(async (_host: string, _code: string, req: { path: string; expectedRoot: string }) => { seen.wrote.push('create'); seen.sentRoots.push(req.expectedRoot); return req.path }),
}))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), listSessions: async () => [], fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn(), probeMissingCwds: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./git-review/ChangesPanel', () => ({ ChangesPanel: () => <div /> }))
vi.mock('./deck/SessionInput', () => ({ SessionInput: () => <div data-testid="input-footer" /> }))

const H = 'host-1'
const serveFiles = () => useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['fs.tree.v1', 'git.file.v1'] } } } as never)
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
const openOldFiles = (tmuxInstance = 'i') => act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'files', hostId: H, sessionCode: OLD, tmuxInstance }, { keepBack: true }))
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
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  serveFiles()
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [TAB]: tabOn(OLD) }, tabOrder: [TAB], activeTabId: TAB, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
  seen.mounted.length = 0
  seen.asked.length = 0
  seen.wrote.length = 0
  seen.sentRoots.length = 0
  seen.drawn.length = 0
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
  return { mounted: seen.mounted, asked: seen.asked, panel: readPanel(PANE) }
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
    expect({ mounted: seen.mounted, asked: seen.asked, panel: readPanel(PANE) }).toEqual(NOTHING)
  })
})

/** The pane as the App draws it: from the tab store, which the restart and the revive write. */
const OTHER_TAB: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-other' }
function LiveTab({ away = false }: { away?: boolean }) {
  const tab = useTabStore((s) => s.tabs[TAB])
  return <TabContent activeTab={away ? OTHER_TAB : tab} allTabs={[tab, OTHER_TAB]} />
}
const liveContent = () => {
  const { layout } = useTabStore.getState().tabs[TAB]
  if (layout.type !== 'leaf' || layout.pane.content.kind !== 'tmux-session') throw new Error('not a session pane')
  return layout.pane.content
}
/** The host's session list arrives: one session, whose code is always the old one's. */
const listArrives = (tmux_instance: string, name = OLD) =>
  act(async () => reconcileHostSessions(H, [{ code: OLD, name, mode: 'terminal', cwd: disk.root, tmux_instance } as Session]))
/** tmux restarts and the session is made again in another directory. `apart`: another session is listed first, so the pane is drawn as terminated in between; `at once` it never is. */
async function restartTmux(how: 'at once' | 'apart') {
  disk.root = '/new-root'
  seen.mounted.length = 0
  seen.asked.length = 0
  seen.drawn.length = 0
  if (how === 'apart') {
    await listArrives('j', 'someone-else')
    expect(liveContent()).toMatchObject({ terminated: 'tmux-restarted', sessionCode: OLD, tmuxInstance: 'i' })
  }
  await listArrives('j')
  expect(liveContent()).toMatchObject({ sessionCode: OLD, tmuxInstance: 'j' })
  expect(liveContent().terminated).toBeUndefined()
}
const roots = (name: string) => screen.queryAllByText(name).length

describe('tmux restarts and the session made again under the same name gets the same code (#4304)', () => {
  // The tree's rows are virtual: the virtualizer reads the scroll box from offsetHeight / offsetWidth.
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
  })
  afterAll(() => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
  })

  /** The pane in `view`, with the tree of the old session open and drawn. */
  async function oldTreeOpen(view: (typeof VIEWS)[number]) {
    disk.root = '/old-root'
    setView(view)
    let r!: ReturnType<typeof render>
    await act(async () => { r = render(<LiveTab />) })
    openOldFiles()
    await act(async () => {})
    expect(viewOnShow()).toBe(view)
    expect(roots('old-root')).toBe(1)
    expect(liveContent().tmuxInstance).toBe('i')
    return r
  }

  it.each(VIEWS.flatMap((v) => (['at once', 'apart'] as const).flatMap((how) => (['s1', 's2'] as const).map((id) => [v, how, id] as const))))(
    '%s view, revived %s, on conversation %s: the old tree is gone and nothing is asked; opened again it is the new one', async (v, how, id) => {
      await oldTreeOpen(v)
      conv.value = ready(id)
      await restartTmux(how)
      // Unlike a pane that moves to another code, this one stays in its view.
      expect(viewOnShow()).toBe(v)
      expect(roots('old-root')).toBe(0)
      expect({ mounted: seen.mounted, asked: seen.asked, panel: readPanel(PANE) }).toEqual(NOTHING)
      expect(seen.drawn).toEqual([]) // not even in the render before the panel is closed

      act(() => openPanel(PANE, conversationBinding(H, id), { kind: 'files', hostId: H, sessionCode: OLD, tmuxInstance: 'j' }))
      await act(async () => {})
      expect([roots('old-root'), roots('new-root')]).toEqual([0, 1])
      expect(seen.asked).toEqual([OLD])
    })

  const enter = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Enter' })
  const WRITES = [
    ['delete', () => {
      act(() => { updateTreeMemory(PANE, (m) => { m.selected = 'a.ts' }) })
      fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' })
      return screen.getByTestId('file-tree-delete-confirm')
    }, (el: HTMLElement) => fireEvent.click(el)],
    ['rename', () => {
      act(() => { updateTreeMemory(PANE, (m) => { m.renaming = { path: 'a.ts', name: 'b.ts' } }) })
      return screen.getByDisplayValue('b.ts')
    }, enter],
    ['create', () => {
      act(() => { updateTreeMemory(PANE, (m) => { m.draft = { parent: '', kind: 'dir', name: 'made' } }) })
      return screen.getByDisplayValue('made')
    }, enter],
  ] as const
  it.each(WRITES.flatMap(([name, ask, go]) => ([false, true] as const).map((restarted) => ({ name, restarted, ask, go }))))(
    '$name asked for in the old tree, tmux restarted: $restarted — it is sent only when not', async ({ name, restarted, ask, go }) => {
      await oldTreeOpen('deck')
      const control = ask()
      if (restarted) await restartTmux('at once')
      expect(control.isConnected).toBe(!restarted)
      await act(async () => { go(control) })
      expect(seen.wrote).toEqual(restarted ? [] : [name])
    })

  it.each([false, true])('switched to another tab and back (the pane unmounts), tmux restarted meanwhile: %s', async (restarted) => {
    const r = await oldTreeOpen('deck')
    await act(async () => { r.rerender(<LiveTab away />) })
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()
    expect(roots('old-root')).toBe(0)
    if (restarted) await restartTmux('at once')
    seen.mounted.length = 0
    seen.asked.length = 0
    seen.drawn.length = 0
    await act(async () => { r.rerender(<LiveTab />) })
    expect(viewOnShow()).toBe('deck')
    expect(roots('old-root')).toBe(restarted ? 0 : 1)
    expect({ mounted: seen.mounted, asked: seen.asked }).toEqual({ mounted: restarted ? [] : [OLD], asked: [] })
    expect([...new Set(seen.drawn)]).toEqual(restarted ? [] : ['i'])
  })

  it.each(['closed', 'under the changes view'] as const)('opened before the generation was known, then %s when it became known: after a restart the button opens the new tree, without the old draft', async (how) => {
    await unknownTreeOpen()
    act(() => { updateTreeMemory(PANE, (m) => { m.renaming = { path: 'a.ts', name: 'b.ts' } }) })
    act(() => { if (how === 'closed') closePanel(PANE); else openPanel(PANE, conversationBinding(H, 's1'), { kind: 'changes' }, { keepBack: true }) })
    expect(roots('old-root')).toBe(0)
    await listArrives('i')
    await restartTmux('at once')
    act(serveFiles)
    fireEvent.click(screen.getByTestId('files-button'))
    await act(async () => {})
    expect([roots('old-root'), roots('new-root')]).toEqual([0, 1])
    expect(screen.queryByDisplayValue('b.ts')).toBeNull()
    expect(seen.asked).toEqual([OLD])
  })

  /** The deck with a tree opened while the pane did not know its generation yet. */
  async function unknownTreeOpen() {
    disk.root = '/old-root'
    useTabStore.setState({ tabs: { [TAB]: { ...first, id: TAB, layout: { type: 'leaf', pane: { id: PANE, content: { ...pane.content, tmuxInstance: '' } } } } as unknown as Tab } })
    setView('deck')
    let r!: ReturnType<typeof render>
    await act(async () => { r = render(<LiveTab />) })
    openOldFiles('')
    await act(async () => {})
    expect(liveContent().tmuxInstance).toBe('')
    expect(roots('old-root')).toBe(1)
    return r
  }

  // The two generations cannot be told apart here (#4315's known limit), so the old tree is drawn again: what protects the new
  // directory is that the write names the root on the screen, which the daemon refuses.
  it.each(WRITES.map(([name, ask, go]) => ({ name, ask, go })))('$name in a tree opened before the generation was known, two generations later in a background tab: it is sent with the root on the screen', async ({ name, ask, go }) => {
    const r = await unknownTreeOpen()
    await act(async () => { r.rerender(<LiveTab away />) })
    await listArrives('i')
    await restartTmux('at once')
    await act(async () => { r.rerender(<LiveTab />) })
    expect(roots('old-root')).toBe(1)
    const control = ask()
    await act(async () => { go(control) })
    expect([seen.wrote, seen.sentRoots]).toEqual([[name], ['/old-root']])
  })

  it('opened before the pane knew its generation: the first one known is taken over, and the next one closes it', async () => {
    await unknownTreeOpen()
    expect(seen.asked).toEqual([OLD])

    await listArrives('i')
    expect(liveContent().tmuxInstance).toBe('i')
    expect(roots('old-root')).toBe(1)
    expect(readPanel(PANE)?.content).toMatchObject({ kind: 'files', tmuxInstance: 'i' })
    expect(seen.asked).toEqual([OLD]) // the remembered level is not listed again

    await restartTmux('at once')
    expect(roots('old-root')).toBe(0)
    expect(readPanel(PANE)).toBeUndefined()
    act(serveFiles) // the host info read fails here, which has emptied the list since
    fireEvent.click(screen.getByTestId('files-button')) // the real button: it opens the tree of the generation the pane has now
    expect(readPanel(PANE)?.content).toMatchObject({ kind: 'files', tmuxInstance: 'j' })
    await act(async () => {})
    expect([roots('old-root'), roots('new-root')]).toEqual([0, 1])
  })
})
