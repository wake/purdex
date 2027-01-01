import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionViewStore, sessionBinding } from '../../stores/useSessionViewStore'
import { useExecutionListStore } from '../../stores/useExecutionListStore'
import { useExecutionStore } from '../../stores/useExecutionStore'
import { useTabStore } from '../../stores/useTabStore'
import { createTab, type PaneContent, type Tab } from '../../types/tab'
import { useAgentStore } from '../../stores/useAgentStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { conversationKey, useConversationStore } from '../../stores/useConversationStore'
import { compositeKey } from '../composite-key'
import { conversationAt, pickTargets } from './targets'

const h = vi.hoisted(() => ({ hidden: new Set<string>(), ready: new Set<string>(), none: new Set<string>(), labels: new Map<string, string>() }))
vi.mock('../shown-hosts', async (orig) => ({ ...(await orig<typeof import('../shown-hosts')>()), isRefShownNow: (ref: string) => !h.hidden.has(ref) }))
vi.mock('../conversations/pane-composer', () => ({ composerOf: (id: string) => (h.ready.has(id) ? 'key' : undefined), hasNoComposer: (id: string) => h.none.has(id) }))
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
  h.hidden.clear(); h.ready.clear(); h.none.clear(); h.labels.clear()
  useAgentStore.setState({ agentTypes: {} })
  useNexHostStore.setState({ byHost: {} })
  useConversationStore.setState({ byKey: {} })
  useSessionViewStore.setState({ byPane: {} })
  useExecutionListStore.setState({ byHost: {} })
  useExecutionStore.setState({ executions: {} })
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

  const list = (items: object[], over = {}) => useExecutionListStore.setState({ byHost: { h1: { items, phase: 'ready', complete: true, ...over } } } as never)
  const row = (over: object) => ({ id: 'e1', state: 'idle', archived: false, ...over })
  it.each([
    ['ended by its row', () => list([row({ state: 'terminated' })]), []],
    ['failed', () => list([row({ state: 'failed' })]), []],
    ['archived: gone from a complete list, whatever its pane last heard', () => { useExecutionStore.getState().setSummary('h1', 'e1', row({}) as never); list([]) }, []],
    ['ended by its pane, with no list yet', () => useExecutionStore.getState().setSummary('h1', 'e1', row({ state: 'terminated' }) as never), []],
    ['missing from a list that was cut', () => list([], { complete: false }), ['w']],
    ['running', () => list([row({ state: 'running' })]), ['w']],
    ['not known yet', () => {}, ['w']],
  ] as [string, () => void, string[]][])('a worker that is %s', (_what, given, expected) => {
    show([['b', BROWSER]], [['w', worker('e1')]])
    given()
    expect(ids()).toEqual(expected)
  })

  it('tells a pane that came to show another conversation', () => {
    const shown = () => pickTargets('b', t).map((x) => x.conversation)
    const seen = [worker('e1'), worker('e2'), worker('e1', 'h2'), session('s1'), session('s1', 'h1', { tmuxInstance: 'later' })].map((content) => {
      show([['b', BROWSER]], [['p', content]])
      view('t1', 'p', 's1')
      return shown()[0]
    })
    expect(new Set(seen).size).toBe(5)
    expect(seen).not.toContain(undefined)
  })

  it('puts those of the same tab first', () => {
    show([['a', worker('e1')]], [['b', BROWSER], ['c', worker('e2')]], [['d', worker('e3')]])
    h.ready.add('c')
    expect(pickTargets('b', t)).toEqual([
      { tabId: 't1', paneId: 'c', conversation: 'execution\0h1\0e2', label: 'e2', sameTab: true },
      { tabId: 't0', paneId: 'a', conversation: 'execution\0h1\0e1', label: 'e1', sameTab: false },
      { tabId: 't2', paneId: 'd', conversation: 'execution\0h1\0e3', label: 'e3', sameTab: false },
    ])
  })

  it('leaves out one of the same tab that has no box to type in, before it counts to thirty', () => {
    show([['b', BROWSER], ['c', worker('none')]], ...Array.from({ length: 30 }, (_, i): [string, PaneContent][] => [[`p${i}`, worker(`e${i}`)]]))
    expect(ids()).toEqual(Array.from({ length: 30 }, (_, i) => `p${i}`))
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

  it('conversationAt finds a pane the list has no room for, and nothing where there is no conversation', () => {
    show([['b', BROWSER]], ...Array.from({ length: 31 }, (_, i): [string, PaneContent][] => [[`p${i}`, worker(`e${i}`)]]))
    expect(['p0', 'p30'].map((id, i) => conversationAt(i ? 't31' : 't1', id))).toEqual(['execution\0h1\0e0', 'execution\0h1\0e30'])
    expect([conversationAt('t0', 'b'), conversationAt('t1', 'p30'), conversationAt('gone', 'p0')]).toEqual([undefined, undefined, undefined])
  })

  const rebuilt = (over = {}) => session('s1', 'h1', { rebuild: { agent: { type: 'cc', sessionId: 'sid' }, ...over } })
  const caps = (send: string, status = 'live') => useConversationStore.setState({ byKey: { [conversationKey('h1', 'sid')]: { status, doc: { capabilities: { send } } } } } as never)
  const given: [string, () => void, object?][] = [
    ['its mounted pane said it has no input', () => h.none.add('p')],
    ['another agent runs in it', () => useAgentStore.setState({ agentTypes: { [compositeKey('h1', 's1')]: 'codex' } })],
    ['its agent has exited', () => {}, { agentExited: { at: 1, reason: 'exit' } }],
    ['its host does not serve conversations', () => useNexHostStore.setState({ byHost: { h1: { daemonCapabilities: [] } } } as never)],
    ['the conversation held for it cannot be sent to', () => caps('not_wired')],
  ]
  it.each(given)('leaves out one of another tab when %s', (_what, arrange, rebuild) => {
    show([['b', BROWSER]], [['p', rebuilt(rebuild)]])
    view('t1', 'p', 's1')
    arrange()
    expect(ids()).toEqual([])
    // it is still the same conversation, only without an input
    expect(conversationAt('t1', 'p')).toBeDefined()
  })

  it.each([
    ['nothing is held for it', () => {}],
    ['it can be sent to', () => caps('keys')],
    ['what is held is from before the connection was lost', () => caps('not_wired', 'reconnecting')],
    ['what is held is for another host', () => useConversationStore.setState({ byKey: { [conversationKey('h2', 'sid')]: { status: 'live', doc: { capabilities: { send: 'not_wired' } } } } } as never)],
  ])('keeps one of another tab when %s', (_what, arrange) => {
    show([['b', BROWSER]], [['p', rebuilt()]])
    view('t1', 'p', 's1')
    arrange()
    expect(ids()).toEqual(['p'])
  })

  it('keeps one of another tab whose mounted input is there, whatever is held for the session it ran before', () => {
    show([['b', BROWSER]], [['p', rebuilt()]])
    view('t1', 'p', 's1')
    caps('not_wired')
    h.ready.add('p')
    expect(ids()).toEqual(['p'])
  })

  it('leaves out a worker of another tab that said it has no input', () => {
    show([['b', BROWSER]], [['w', worker('e1')]])
    h.none.add('w')
    expect(ids()).toEqual([])
  })
})
