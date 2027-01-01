import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionViewStore, sessionBinding } from '../../stores/useSessionViewStore'
import { useTabStore } from '../../stores/useTabStore'
import { createTab, type PaneContent, type Tab } from '../../types/tab'
import { pickTargets } from './targets'

const h = vi.hoisted(() => ({ hidden: new Set<string>(), ready: new Set<string>(), summaries: new Map<string, unknown>(), labels: new Map<string, string>() }))
vi.mock('../shown-hosts', async (orig) => ({ ...(await orig<typeof import('../shown-hosts')>()), isRefShownNow: (ref: string) => !h.hidden.has(ref) }))
vi.mock('../conversations/pane-composer', () => ({ composerOf: (id: string) => (h.ready.has(id) ? 'key' : undefined) }))
vi.mock('../nex/worker-summary', () => ({ readWorkerSummary: (_host: string, id: string) => h.summaries.get(id) ?? null }))
vi.mock('../host-look', () => ({ hostLookOf: (ref: string) => ref, hostLabel: (ref: string) => ref.toUpperCase() }))
vi.mock('../pane-display-label', () => ({
  paneDisplayLabelNow: (c: PaneContent) => { const id = c.kind === 'tmux-session' ? c.sessionCode : c.kind === 'execution' ? c.executionId : ''; return h.labels.get(id) ?? id },
}))

const t = (key: string) => key
const session = (sessionCode: string, hostId = 'h1', over = {}): PaneContent => ({ kind: 'tmux-session', hostId, sessionCode, mode: 'terminal', cachedName: '', tmuxInstance: '', ...over }) as PaneContent
const worker = (executionId: string, host = 'h1'): PaneContent => ({ kind: 'execution', executionId, host })
const pane = (content: PaneContent, id: string) => ({ type: 'leaf' as const, pane: { id, content } })
const BROWSER: PaneContent = { kind: 'browser', url: 'https://a.example/' }

/** Tabs t0, t1, …, each with the given panes side by side. */
function show(...tabs: [id: string, content: PaneContent][][]) {
  const made = tabs.map((panes, i): Tab => ({
    ...createTab({ kind: 'dashboard' }), id: `t${i}`,
    layout: panes.length === 1 ? pane(panes[0][1], panes[0][0])
      : { type: 'split', id: `s${i}`, direction: 'h', sizes: panes.map(() => 100 / panes.length), children: panes.map(([id, c]) => pane(c, id)) },
  }))
  useTabStore.setState({ tabs: Object.fromEntries(made.map((tab) => [tab.id, tab])), tabOrder: made.map((tab) => tab.id) })
}
const view = (tabId: string, paneId: string, code: string, v: 'deck' | 'chat' = 'deck') =>
  useSessionViewStore.getState().setView(tabId, paneId, sessionBinding('h1', code), v)
const ids = () => pickTargets('b', t).map((x) => x.paneId)

beforeEach(() => {
  h.hidden.clear(); h.ready.clear(); h.summaries.clear(); h.labels.clear()
  useSessionViewStore.setState({ byPane: {} })
})

describe('pickTargets', () => {
  it('has the deck, the chat and the worker, and not a terminal or the browser', () => {
    show([['b', BROWSER]], [['deck', session('s1')]], [['chat', session('s2')]], [['term', session('s3')]], [['work', worker('e1')]])
    view('t1', 'deck', 's1')
    view('t2', 'chat', 's2', 'chat')
    expect(ids()).toEqual(['deck', 'chat', 'work'])
  })

  it('leaves out a view that was chosen for another session, a session that ended, and a host that is hidden', () => {
    show([['b', BROWSER]], [['old', session('now')]], [['ended', session('s1', 'h1', { terminated: 'session-closed' })]], [['far', worker('e1', 'h2')]])
    view('t1', 'old', 'before')
    view('t2', 'ended', 's1')
    h.hidden.add('h2')
    expect(ids()).toEqual([])
  })

  it.each([[{ state: 'terminated' }, []], [{ state: 'failed' }, []], [{ state: 'idle', archived: true }, []], [{ state: 'running' }, ['w']], [null, ['w']]])('a worker that is %j', (summary, expected) => {
    show([['b', BROWSER]], [['w', worker('e1')]])
    if (summary) h.summaries.set('e1', { archived: false, ...summary })
    expect(ids()).toEqual(expected)
  })

  it('puts those of the same tab first, and says which have an input now', () => {
    show([['a', worker('e1')]], [['b', BROWSER], ['c', worker('e2')]], [['d', worker('e3')]])
    h.ready.add('c')
    expect(pickTargets('b', t)).toEqual([
      { tabId: 't1', paneId: 'c', label: 'e2', sameTab: true, ready: true },
      { tabId: 't0', paneId: 'a', label: 'e1', sameTab: false, ready: false },
      { tabId: 't2', paneId: 'd', label: 'e3', sameTab: false, ready: false },
    ])
  })

  it('names the host only for those with the same name', () => {
    show([['b', BROWSER]], [['x', worker('e1', 'h1')]], [['y', worker('e2', 'h2')]], [['z', worker('e3', 'h1')]])
    h.labels.set('e1', 'Fix').set('e2', 'Fix')
    expect(pickTargets('b', t).map((x) => x.label)).toEqual(['Fix · H1', 'Fix · H2', 'e3'])
  })

  it('gives main no more than its menu takes', () => {
    show([['b', BROWSER]], ...Array.from({ length: 31 }, (_, i): [string, PaneContent][] => [[`p${i}`, worker(`e${i}`)]]))
    h.labels.set('e0', 'x'.repeat(300))
    const targets = pickTargets('b', t)
    expect([targets.length, targets[0].label.length]).toEqual([30, 200])
  })
})
