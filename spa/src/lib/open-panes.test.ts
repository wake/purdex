// What a device remembers per pane survives a profile switch and goes when its tab is gone for good (#4644). The switch is the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../features/workspace/store'
import { useBrowserLastUrlStore } from '../stores/useBrowserLastUrlStore'
import { MASTER_PROFILE_ID, useLocalProfilesStore } from '../stores/useLocalProfilesStore'
import type { ParkedWorld } from '../stores/useLocalProfilesStore'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { selectSessionView, useSessionViewStore, viewKey } from '../stores/useSessionViewStore'
import { useTabStore } from '../stores/useTabStore'
import type { Tab } from '../types/tab'
import { dockKey, emptyDraft, readDockDraft, writeDockDraft } from './conversations/dock-memory'
import './conversations/pane-release' // in the app it lets go of the same memories
import { draftKey, readDraft, writeDraft } from './conversations/draft-memory'
import { isFolded, noteDeckPane, setOpen } from './conversations/fold-memory'
import { readScrollMemo, writeScrollMemo } from './nex/transcript-scroll-memory'
import { watchOpenTabs } from './open-panes'
import { STORAGE_KEYS } from './storage'
import { __resetMasterWorldForTest } from './profile/master-world'
import { deleteSlave, switchActiveProfile } from './profile/switch-active'

const SLAVE = 's1'
const leaf = (id: string, content: object): Tab =>
  ({ id, pinned: false, locked: false, createdAt: 1, layout: { type: 'leaf', pane: { id: `p-${id}`, content } } }) as unknown as Tab
const session = (id: string) => leaf(id, { kind: 'tmux-session', hostId: 'h1', sessionCode: `c-${id}`, mode: 'terminal', cachedName: id, tmuxInstance: 'i' })
const browser = (id: string) => leaf(id, { kind: 'browser', url: 'https://a.test/' })
const world = (p: string): ParkedWorld => {
  const tabs = [session(`${p}-term`), browser(`${p}-web`)]
  return {
    workspaces: [{ id: `${p}-ws`, name: p, tabs: tabs.map((t) => t.id), activeTabId: tabs[0].id }],
    tabs: Object.fromEntries(tabs.map((t) => [t.id, t])),
    activeWorkspaceId: `${p}-ws`, activeTabId: tabs[0].id,
  }
}
function putOnScreen(w: ParkedWorld, worldId: string): void {
  useTabStore.setState({ tabs: w.tabs, tabOrder: Object.keys(w.tabs), activeTabId: w.activeTabId, visitHistory: [], worldId, worldEpoch: 0 })
  useWorkspaceStore.setState({ workspaces: w.workspaces, activeWorkspaceId: w.activeWorkspaceId, worldId, worldEpoch: 0 })
}

const questions = [{ question: 'q', header: 'h', multiple: false, options: [{ label: 'x', description: '' }] }] as unknown as Parameters<typeof emptyDraft>[0]

/** Everything kept for the panes of world `p`: the session on the deck, scrolled, unfolded, half answered; the browser followed to /b. */
function fill(p: string): void {
  const pane = `p-${p}-term`
  useSessionViewStore.getState().setView(`${p}-term`, pane, 'b', 'deck')
  noteDeckPane(pane)
  setOpen(`${pane}\0sess`, 'k', true)
  writeScrollMemo(pane, { scrollTop: 5, atBottom: false, view: 'deck', firstTurn: 1 })
  writeDockDraft(dockKey(pane, 'ap'), { ...emptyDraft(questions), reply: 'half' })
  writeDraft(draftKey(pane, 'h1', 'sess'), 'typing')
  usePaneFocusStore.getState().touch(`${p}-term`, pane)
  useBrowserLastUrlStore.setState((s) => ({ byPane: { ...s.byPane, [`p-${p}-web`]: { from: 'https://a.test/', url: 'https://a.test/b' } } }))
}
function kept(p: string) {
  const pane = `p-${p}-term`
  return {
    view: selectSessionView(`${p}-term`, pane, 'b')(useSessionViewStore.getState()) === 'deck',
    fold: isFolded(`${pane}\0sess`, 'k'),
    scroll: readScrollMemo(pane) !== undefined,
    dock: readDockDraft(dockKey(pane, 'ap'), questions).reply === 'half',
    draft: readDraft(draftKey(pane, 'h1', 'sess')) !== undefined,
    focus: `${p}-term` in usePaneFocusStore.getState().recent,
    url: `p-${p}-web` in useBrowserLastUrlStore.getState().byPane,
  }
}
const ALL = { view: true, fold: true, scroll: true, dock: true, draft: true, focus: true, url: true }
const NONE = { view: false, fold: false, scroll: false, dock: false, draft: false, focus: false, url: false }
const settle = () => Promise.resolve()

beforeEach(async () => {
  localStorage.clear()
  __resetMasterWorldForTest()
  useLocalProfilesStore.setState({ slaves: { [SLAVE]: { id: SLAVE, name: 's', createdAt: 1, shownHostIds: [], world: world('s') } }, slaveOrder: [SLAVE], activeProfileId: MASTER_PROFILE_ID, parkedMaster: null, worldEpoch: 0, master: { name: null } })
  putOnScreen(world('m'), MASTER_PROFILE_ID)
  await settle()
  fill('m')
  fill('s')
})
afterEach(() => vi.restoreAllMocks())

describe('a profile switch', () => {
  it('keeps what was remembered for both worlds, there and back', async () => {
    expect(await switchActiveProfile(SLAVE)).toEqual({ ok: true })
    await settle()
    expect([kept('m'), kept('s')]).toEqual([ALL, ALL])
    expect(await switchActiveProfile(MASTER_PROFILE_ID)).toEqual({ ok: true })
    await settle()
    expect([kept('m'), kept('s')]).toEqual([ALL, ALL])
  })

  it('that fails and is rolled back keeps both', async () => {
    const setState = useWorkspaceStore.setState
    let calls = 0
    vi.spyOn(useWorkspaceStore, 'setState').mockImplementation((...args: unknown[]) => {
      if (++calls === 1) throw new Error('write failed')
      ;(setState as (...a: unknown[]) => void)(...args)
    })
    expect(await switchActiveProfile(SLAVE)).toMatchObject({ ok: false, reason: 'write-failed' })
    await settle()
    expect([kept('m'), kept('s')]).toEqual([ALL, ALL])
  })

  // Another window reads the three stores one by one, in any order, each in its own task.
  const orders = [['tab', 'ws', 'local'], ['local', 'tab', 'ws'], ['ws', 'local', 'tab']] as const
  it.each(orders)('made in another window keeps both while it arrives: %s, %s, %s', async (...order) => {
    const [m, s] = [world('m'), world('s')]
    const tag = { worldId: SLAVE, worldEpoch: 7 }
    const arrive = {
      tab: () => useTabStore.setState({ tabs: s.tabs, tabOrder: Object.keys(s.tabs), activeTabId: s.activeTabId, ...tag }),
      ws: () => useWorkspaceStore.setState({ workspaces: s.workspaces, activeWorkspaceId: s.activeWorkspaceId, ...tag }),
      local: () => useLocalProfilesStore.setState((l) => ({ slaves: { [SLAVE]: { ...l.slaves[SLAVE], world: null } }, activeProfileId: SLAVE, parkedMaster: m, worldEpoch: 7 })),
    }
    // the recovery a mismatch asks for would read this test's storage
    for (const store of [useTabStore, useWorkspaceStore, useLocalProfilesStore]) vi.spyOn(store.persist, 'rehydrate').mockResolvedValue(undefined)
    for (const step of order) {
      arrive[step]()
      await settle()
    }
    expect([kept('m'), kept('s')]).toEqual([ALL, ALL])
  })
})

describe('what is gone for good', () => {
  it('a closed tab takes what was remembered for it, and only that', async () => {
    useTabStore.getState().closeTab('m-term')
    await settle()
    expect([kept('m'), kept('s')]).toEqual([{ ...NONE, url: true }, ALL])
    useTabStore.getState().closeTab('m-web')
    await settle()
    expect([kept('m'), kept('s')]).toEqual([NONE, ALL])
  })

  it('a deleted profile takes what was remembered for its parked world', async () => {
    expect(deleteSlave(SLAVE)).toEqual({ ok: true })
    await settle()
    expect([kept('m'), kept('s')]).toEqual([ALL, NONE])
  })

  it('a tab closed while another window\'s switch is arriving goes once the switch has arrived', async () => {
    for (const store of [useTabStore, useWorkspaceStore, useLocalProfilesStore]) vi.spyOn(store.persist, 'rehydrate').mockResolvedValue(undefined)
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, worldEpoch: 7 })
    useLocalProfilesStore.setState({ worldEpoch: 7 })
    await settle()
    expect(kept('m')).toEqual(ALL)
    useWorkspaceStore.setState({ worldEpoch: 7 })
    await settle()
    expect(kept('m')).toEqual(NONE)
  })
})

describe('before the profiles have been read from storage', () => {
  it('nothing goes: a parked world is not visible yet', async () => {
    const hydrated = vi.spyOn(useLocalProfilesStore.persist, 'hasHydrated').mockReturnValue(false)
    useLocalProfilesStore.setState({ slaves: {}, slaveOrder: [] })
    useTabStore.getState().closeTab('m-term')
    await settle()
    expect([kept('m'), kept('s')]).toEqual([ALL, ALL])
    hydrated.mockRestore()
    await useLocalProfilesStore.persist.rehydrate()
    await settle()
    expect(kept('m').view).toBe(false)
  })
})

describe('another window\'s switch of which one notice never arrives', () => {
  it('is read from storage, so a tab closed since is still let go', async () => {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEYS.WORKSPACES)!)
    useTabStore.setState({ worldEpoch: 7 })
    useLocalProfilesStore.setState({ worldEpoch: 7 })
    stored.state.worldEpoch = 7
    localStorage.setItem(STORAGE_KEYS.WORKSPACES, JSON.stringify(stored))
    useTabStore.getState().closeTab('m-term')
    await vi.waitFor(() => expect(kept('m')).toEqual({ ...NONE, url: true }))
  })
})

// A window in the background gets its notices late and one by one: the tabs or the profiles before the records.
describe('a cleanup with records another window has written since', () => {
  const elsewhere = (key: string, paneKey: string, record: object) => {
    const stored = JSON.parse(localStorage.getItem(key)!)
    stored.state.byPane[paneKey] = record
    localStorage.setItem(key, JSON.stringify(stored))
  }
  it.each([
    ['a deleted profile', 's', () => void deleteSlave(SLAVE)],
    ['closed tabs', 'm', () => { for (const id of ['m-web', 'm-term']) useTabStore.getState().closeTab(id) }],
  ])('%s takes its own records only, and writes no old one back', async (_name, gone, go) => {
    const stays = gone === 'm' ? 's-term' : 'm-term'
    elsewhere(STORAGE_KEYS.SESSION_VIEW, viewKey(stays, `p-${stays}`), { view: 'chat', binding: 'b' })
    useTabStore.getState().addTab(browser('two'))
    elsewhere(STORAGE_KEYS.BROWSER_LAST_URL, 'p-two', { from: 'https://a.test/', url: 'https://a.test/new' })
    // a pane opened there, whose tab has not arrived here yet
    elsewhere(STORAGE_KEYS.SESSION_VIEW, viewKey('m-term', 'p-new'), { view: 'deck', binding: 'b' })
    elsewhere(STORAGE_KEYS.BROWSER_LAST_URL, 'p-new', { from: 'https://a.test/', url: 'https://a.test/new' })
    go()
    await settle()
    const stored = (key: string) => JSON.parse(localStorage.getItem(key)!).state.byPane
    expect(stored(STORAGE_KEYS.BROWSER_LAST_URL)['p-two']?.url).toBe('https://a.test/new')
    expect(stored(STORAGE_KEYS.BROWSER_LAST_URL)).toHaveProperty(['p-new'])
    expect(stored(STORAGE_KEYS.BROWSER_LAST_URL)).not.toHaveProperty([`p-${gone}-web`])
    expect(stored(STORAGE_KEYS.SESSION_VIEW)).toHaveProperty([viewKey('m-term', 'p-new')])
    expect(stored(STORAGE_KEYS.SESSION_VIEW)).not.toHaveProperty([viewKey(`${gone}-term`, `p-${gone}-term`)])
    expect(stored(STORAGE_KEYS.SESSION_VIEW)[viewKey(stays, `p-${stays}`)].view).toBe('chat')
  })
})

describe('watchOpenTabs', () => {
  it('uninstalled, does not run the look it had scheduled', async () => {
    const prune = vi.fn()
    const off = watchOpenTabs(prune)
    useTabStore.getState().closeTab('m-term')
    off()
    await settle()
    expect(prune).not.toHaveBeenCalled()
  })
})
