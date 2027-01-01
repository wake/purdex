// spa/src/hooks/useSendQueueDriver.lost.test.tsx — deck-send-lingering P1c (C3): a message whose stage the daemon's ledger lost is settled from what the App
// holds. The REAL TabContent -> SessionPaneContent (its own wiring of the driver) -> DeckPane chain, the real store and queue, a fake daemon.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TabContent } from '../components/TabContent'
import { SessionPaneContent } from '../components/SessionPaneContent'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../lib/module-registry'
import { clearAllDrafts, draftKey } from '../lib/conversations/draft-memory'
import { clearAllAdapters } from '../lib/conversations/deck-adapter'
import { clearAllSendQueues, sendQueueFor, READ_GRACE_MS, UNDO_MS } from '../lib/conversations/send-queue'
import { releasePane, retireStaleSessions } from '../lib/conversations/pane-release'
import { unboundSendPort } from '../lib/conversations/send'
import { BACKOFF_START_MS, resetConversationStore, useConversationStore } from '../stores/useConversationStore'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import { useI18nStore } from '../stores/useI18nStore'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useSessionViewStore, sessionBinding } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { ConversationSocketOptions } from '../lib/conversations/ws'
import type { ConversationItem, Frame, Header, Snapshot, Stage, Turn } from '../lib/conversations/types'

HTMLElement.prototype.scrollTo = function () {} as never

const H = 'host-1'
const CODE = 'dev001'
const S = 'aaaaaaaa-1111-4111-8111-111111111111'
const TEXT = 'hello there'

const api = vi.hoisted(() => ({ snapshot: vi.fn(), increment: vi.fn(), post: vi.fn() }))
vi.mock('../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../lib/conversations/api')>()),
  fetchConversationSnapshot: api.snapshot,
  fetchConversationIncrement: api.increment,
}))
/** The conversation the pane reads, when a test moves it off `S`. */
const reads = vi.hoisted(() => ({ session: '' }))
const socks = vi.hoisted(() => ({ list: [] as Array<ConversationSocketOptions & { seq?: number }> }))
vi.mock('../lib/conversations/ws', () => ({
  openConversationSocket: (opts: ConversationSocketOptions) => { socks.list.push(opts); return { close: () => {} } },
}))
vi.mock('./useConversationOfPane', () => ({
  useConversationOfPane: () => {
    const id = reads.session || S
    const entry = useConversationStore((s) => s.byKey[`${H}\0${id}`])
    useEffect(() => useConversationStore.getState().acquire(H, id), [id])
    return entry ? { state: 'ready' as const, hostId: H, sessionId: id, entry } : { state: 'loading' as const }
  },
}))
vi.mock('./useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
vi.mock('../components/TerminalView', () => ({ default: () => <div data-testid="terminal-view" /> }))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')), pinnedHostFetch: api.post }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))

const Other = () => <div data-testid="other-tab" />
const sessionTab: Tab = { ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const KEY = draftKey(paneId, H, S)

const header = (over: Partial<Header> = {}): Header => ({ title: 't', status: 'running', backend: 'terminal', live: true, ...over })
const earlier = { type: 'user', id: 'u0', at: 1, index: 0, text: 'earlier', source: 'user' } as ConversationItem // a turn with no items is not a deck
const turn = (items: ConversationItem[] = [], over: Partial<Turn> = {}): Turn => ({ id: 't0', index: 0, started_at: 1, outcome: 'done', items: [earlier, ...items], ...over })
const snapshot = (turns: Turn[] = [turn()], cursor = 'e:1'): Snapshot => ({
  conversation: { key: { host_id: H, provider: 'claude', session_id: S }, backend: 'terminal', provider: 'claude', title: 't', status: 'running', capabilities: { send: 'prompt' }, turns },
  header: header(), window: { first_index: 0, last_index: 0, total_turns: 1, has_more_before: false }, cursor,
})
const echo = (at = 1_002_000, over: object = {}): ConversationItem => ({ type: 'user', id: `u${at}`, at, index: 1, text: TEXT, source: 'user', ...over }) as ConversationItem
const row = { text: TEXT, at: 1_002_000, source: 'user' }

const frame = (type: string, value: unknown) => act(() => {
  const sock = socks.list[socks.list.length - 1]
  sock.onFrame({ type, seq: (sock.seq = (sock.seq ?? 0) + 1), value } as Frame)
})
const changes = (items: ConversationItem[] = [], h: Partial<Header> = {}) =>
  frame('conversation.changes', { changes: items.length ? [{ turn: { id: 't0', index: 0, started_at: 1, outcome: 'done' }, items }] : [], header: header(h), cursor: 'e:2' })
const stages = (list: Stage[], full?: boolean) => frame('conversation.stages', { stages: list, ...(full ? { full } : {}) })
const lose = () => stages([], true)
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const drop = () => act(() => { socks.list[socks.list.length - 1].onClose({ gap: false, failed: false }) })
const reconnect = async () => { drop(); await tick(BACKOFF_START_MS + 1) }

const t = (key: string) => useI18nStore.getState().t(key)
const q = () => sendQueueFor(KEY, () => unboundSendPort(H, S))
const bubbles = () => screen.queryAllByTestId('queued-message')
const mark = () => screen.getByTestId('stage-mark').textContent
const buttons = () => Array.from(screen.getByTestId('queued-message').querySelectorAll('button'), (b) => b.textContent)
const click = (label: string) => fireEvent.click(screen.getByRole('button', { name: label }))
const submits = () => api.post.mock.calls.filter((c) => String(c[1]).endsWith('/submit'))
const show = (tab: Tab) => <TabContent activeTab={tab} allTabs={[sessionTab, dashTab]} />

async function typeAndSend() {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: TEXT } })
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  await tick(UNDO_MS)
}
/** A message handed over and reported `queued` (with the host's Enter time) on a live pane. */
async function sent(st: Partial<Stage> = { entered_at: 1_001_000 }) {
  const ui = render(show(sessionTab))
  await tick(0)
  changes()
  await typeAndSend()
  const id = q().entries()[0].id
  stages([{ client_msg_id: id, stage: 'queued', at: 1_002_000, ...st }])
  expect(mark()).toBe(t(st.stage === 'entered' ? 'deck.stage.host' : 'deck.stage.queued'))
  return { ui, id }
}
/** Entered and never seen on the queue: what may be called 「沒有送到」. */
const entered = () => sent({ stage: 'entered', entered_at: 1_001_000 })
/** Lost and, a minute later, called 「沒有送到」. */
async function undelivered() {
  const r = await entered()
  lose()
  expect(mark()).toBe(t('deck.stage.unknown'))
  await tick(60_000)
  expect(mark()).toBe(t('deck.stage.not_delivered'))
  return r
}

beforeEach(() => {
  cleanup()
  vi.useFakeTimers(); vi.setSystemTime(1_000_000)
  socks.list = []
  reads.session = ''
  api.snapshot.mockReset().mockResolvedValue(snapshot())
  api.increment.mockReset().mockResolvedValue({ kind: 'changes', increment: { changes: [], header: header(), cursor: 'e:2' } })
  api.post.mockReset().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ outcome: 'handed', mode: 'fill' }))))
  resetConversationStore(); useUnattendedStore.getState().reset()
  clearAllDrafts(); clearAllSendQueues(); clearAllAdapters()
  useUnattendedStore.getState().setStagesSupport(H, 'yes')
  useSessionStore.setState({ sessions: {} })
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent as React.ComponentType<PaneRendererProps> }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab }, tabOrder: [sessionTab.id], activeTabId: sessionTab.id, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
  useSessionViewStore.getState().setView(sessionTab.id, paneId, sessionBinding(H, CODE), 'deck')
})
afterEach(() => { cleanup(); resetConversationStore(); vi.useRealTimers(); clearAllSendQueues(); clearAllDrafts(); useUnattendedStore.getState().reset() })

/** The message is off the queue and on the screen once (the transcript's copy). */
function settled() {
  expect(q().entries()).toEqual([])
  expect(bubbles()).toHaveLength(0)
  expect(screen.getAllByText(TEXT)).toHaveLength(1)
}

describe('a message the ledger lost', () => {
  it('the daemon restarted and the conversation has it: settled, shown once', async () => {
    await sent()
    await reconnect()
    frame('conversation.snapshot', snapshot([turn([echo()])], 'f:1'))
    settled()
  })

  it('woke from sleep (cursor resume, a full list without it) and the conversation has it: settled', async () => {
    await sent()
    await reconnect()
    changes([echo()])
    lose()
    settled()
  })

  it('it is still on the queue: 「在佇列」 in one bubble, however long; when the row goes and the item is there, settled', async () => {
    await sent()
    await reconnect()
    changes([], { queued: [row] })
    lose()
    await tick(10 * 60_000)
    expect(mark()).toBe(t('deck.stage.queued'))
    expect(q().entries()[0]).toMatchObject({ state: 'sent' })
    expect(bubbles()).toHaveLength(1)
    expect(screen.queryByTestId('header-queued')).toBeNull()
    changes([echo()], { queued: [] })
    settled()
    expect(screen.queryByTestId('header-queued')).toBeNull()
  })

  it.each([
    ['the stage it lost was 「在佇列」', sent, () => {}],
    ['a row of its text showed after the loss', entered, () => { changes([], { queued: [row] }); changes([], { queued: [] }) }],
  ])('seen on the queue (%s), the row goes and nothing else: 「不確定」 however long, then its item settles it', async (_name, start, sighting) => {
    const { ui } = await start()
    lose()
    sighting()
    changes([], { queued: [] })
    await tick(10 * 60_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    ui.rerender(show(dashTab))
    await tick(2 * 60_000)
    ui.rerender(show(sessionTab))
    await tick(0)
    changes()
    lose()
    expect(mark()).toBe(t('deck.stage.unknown'))
    changes([echo()])
    settled()
  })

  it('it claimed a queue row that left before the loss: 「不確定」 however long, never 「沒有送到」', async () => {
    await entered()
    changes([], { queued: [row] })
    changes([], { queued: [] })
    expect(q().entries()[0]).toMatchObject({ claimAt: row.at }) // the claim outlives its row
    lose()
    await tick(10 * 60_000)
    changes()
    expect(mark()).toBe(t('deck.stage.unknown'))
  })

  it('the loss found long after the hand-out: the minute counts from the finding', async () => {
    await entered()
    await tick(5 * 60_000)
    lose()
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('the row goes before the minute is up: back to 「不確定」', async () => {
    await sent()
    changes([], { queued: [row] })
    lose()
    expect(mark()).toBe(t('deck.stage.queued'))
    changes([], { queued: [] })
    expect(mark()).toBe(t('deck.stage.unknown'))
    expect(q().entries()[0]).toMatchObject({ state: 'maybe' })
  })

  it('nowhere after a minute: 「沒有送到」, and 「再試一次」 sends it once', async () => {
    await undelivered()
    expect(buttons()).toEqual([t('deck.send.retry'), t('deck.send.dismiss')])
    click(t('deck.send.retry'))
    await tick(UNDO_MS)
    await tick(5 * 60_000)
    expect(submits()).toHaveLength(2)
  })

  it('the link is down across the minute: no conclusion until it is back; a conclusion reached stays while it is down', async () => {
    await entered()
    lose()
    drop()
    await tick(2 * 60_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    changes()
    lose()
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    drop()
    await tick(BACKOFF_START_MS * 4)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it.each([['with no id', {}], ['carrying its own id', null]])('called 「沒有送到」, then the item shows up (%s): settled', async (_name, over) => {
    const { id } = await undelivered()
    changes([echo(1_002_000, over ?? { client_msg_id: id })])
    settled()
  })

  it('the daemon never gave an Enter time: 「不確定」 as before, never 「沒有送到」', async () => {
    await sent({})
    lose()
    await tick(5 * 60_000)
    changes()
    expect(mark()).toBe(t('deck.stage.unknown'))
    expect(buttons()).toEqual([t('deck.send.resend'), t('deck.send.dismiss')])
  })

  it.each([
    ['the queue may be missing rows', () => changes([], { queue_cut: true })],
    ['the turn has steps left out', () => frame('conversation.snapshot', snapshot([turn([], { omitted_items: 3 })], 'f:1'))],
  ])('%s: stays 「不確定」', async (_name, evidence) => {
    await sent()
    evidence()
    lose()
    await tick(5 * 60_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
  })

  it('the daemon speaks of it again: its word stands, not the App\'s', async () => {
    const { id } = await undelivered()
    stages([{ client_msg_id: id, stage: 'queued', at: 1_100_000, entered_at: 1_001_000 }])
    expect(mark()).toBe(t('deck.stage.queued'))
    expect(q().entries()[0]).toMatchObject({ state: 'sent' })
    expect(q().entries()[0].lost).toBeUndefined()
  })

  it('a host that stops reporting stages: the App\'s verdict goes with them', async () => {
    await undelivered()
    act(() => { q().setStagesMode(false) })
    expect(q().entries()[0]).toMatchObject({ state: 'maybe', outcome: { kind: 'unknown' } })
    expect(q().entries()[0].lost).toBeUndefined()
  })

  it('across a tab switch: nothing is concluded while the pane is away, it is judged on return, and the verdict survives leaving again', async () => {
    const { ui } = await entered()
    lose()
    ui.rerender(show(dashTab))
    expect(screen.queryByTestId('queued-message')).toBeNull() // really unmounted
    await tick(2 * 60_000)
    expect(q().entries()[0]).toMatchObject({ state: 'maybe' })
    ui.rerender(show(sessionTab))
    await tick(0)
    changes()
    lose()
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    ui.rerender(show(dashTab))
    await tick(2 * 60_000)
    ui.rerender(show(sessionTab))
    await tick(0)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('sent again by hand: one item for two of one text does not settle the newer one', async () => {
    await sent()
    lose()
    click(t('deck.send.resend'))
    click(t('deck.send.resend_yes'))
    await tick(UNDO_MS)
    const id = q().entries()[1].id
    stages([{ client_msg_id: id, stage: 'queued', at: 1_011_000, entered_at: 1_010_000 }])
    lose()
    changes([echo(1_011_000)])
    expect(q().entries().map((e) => e.state)).toEqual(['superseded', 'maybe'])
    expect(mark()).toBe(t('deck.stage.unknown'))
  })

  it.each([['queued', [row]], ['absent', []], ['unsure', [{ ...row, source: 'peer' }]]])('the same evidence again changes nothing (%s)', async (kind, rows) => {
    const { ui } = await entered()
    lose()
    ui.unmount() // no screen reports over the evidence below
    await tick(60_000)
    const ev = { items: [], shownRows: rows, rawRows: rows, queueCut: kind === 'unsure', stages: {}, live: true, coveredFrom: -Infinity }
    act(() => { q().setEvidence(ev) })
    await tick(60_000) // the screen was away: the minute starts with this evidence
    expect(q().entries()[0].stage?.stage).toBe(kind === 'queued' ? 'queued' : kind === 'absent' ? 'failed' : 'unknown')
    let emits = 0
    const off = q().subscribe(() => { emits++ })
    act(() => { q().setEvidence(ev) })
    off()
    expect(emits).toBe(0)
  })
})

// after a resume the daemon sends the changes first and its whole ledger second: in between, the stages held are the old connection's
describe('a resume: nothing is judged until this connection has given the whole ledger', () => {
  const other = () => stages([{ client_msg_id: 'other', stage: 'read', at: 1_003_000, item_id: 'u1002000' }], true)
  const known = () => useConversationStore.getState().byKey[`${H}\0${S}`].doc.stagesKnown
  async function lostThenResumed() {
    await sent()
    lose()
    await reconnect()
  }

  it('a new item of the same text in the first frame is someone else\'s by the second', async () => {
    await lostThenResumed()
    changes([echo()])
    expect(q().entries()).toHaveLength(1)
    other()
    expect(q().entries()).toHaveLength(1)
    expect(mark()).toBe(t('deck.stage.unknown'))
  })

  it('the HTTP read answered with a whole snapshot: still not before the ledger', async () => {
    await sent()
    lose()
    api.increment.mockResolvedValue({ kind: 'snapshot', snapshot: snapshot([turn()], 'f:1') })
    await reconnect()
    changes([echo()])
    expect(q().entries()).toHaveLength(1)
    other()
    expect(q().entries()).toHaveLength(1)
  })

  it('a ledger that says nothing new still opens the judging', async () => {
    await lostThenResumed()
    changes([echo()])
    expect(q().entries()).toHaveLength(1)
    lose()
    settled()
  })

  it('the link dropping closes it at once', async () => {
    await sent()
    lose()
    expect(known()).toBe(true)
    drop()
    expect(known()).toBe(false)
  })
})

describe('only time on a settled link counts towards the minute', () => {
  it('the HTTP read lost it, the ledger came 70 s later: a full minute from then', async () => {
    await entered()
    api.increment.mockResolvedValue({ kind: 'snapshot', snapshot: snapshot([turn()], 'f:1') })
    await reconnect()
    await tick(70_000)
    lose()
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('「沒有送到」 does not flicker when the link drops and comes back', async () => {
    await undelivered()
    await reconnect()
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    changes()
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    lose()
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('a tab switch, even with the link kept, starts the minute again; a verdict already reached does not flicker', async () => {
    const { ui } = await entered()
    lose()
    await tick(40_000)
    ui.rerender(show(dashTab))
    await tick(25_000) // under CLOSE_AFTER_MS: the stream stays
    ui.rerender(show(sessionTab))
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    ui.rerender(show(dashTab))
    ui.rerender(show(sessionTab))
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('the drop was seen, then the pane left: the first evidence on return is live and still starts a full minute', async () => {
    const { ui } = await entered()
    lose()
    drop()
    const release = useConversationStore.getState().acquire(H, S) // another holder keeps the stream while the pane is away
    ui.rerender(show(dashTab))
    await tick(70_000)
    changes()
    lose()
    ui.rerender(show(sessionTab))
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
    release()
  })

  it('the link dropped and came back while the pane was away: the live evidence on return starts a full minute', async () => {
    const { ui } = await entered()
    lose()
    await tick(50_000)
    ui.rerender(show(dashTab))
    await reconnect() // under CLOSE_AFTER_MS: the store keeps the stream, and the pane sees none of this
    changes()
    lose()
    await tick(12_000)
    ui.rerender(show(sessionTab))
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it.each([['without it', false], ['with it', true]])('a reset: nothing is concluded before the snapshot (%s)', async (_name, has) => {
    await entered()
    lose()
    frame('conversation.reset', {})
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    frame('conversation.snapshot', snapshot([turn(has ? [echo()] : [])], 'f:1'))
    if (has) settled()
    else expect(mark()).toBe(t('deck.stage.unknown'))
  })
})

// a tab the alive pool keeps mounted is only hidden: it sees the link as a shown one does
describe('a hidden tab that stays mounted', () => {
  async function hidden() {
    useUISettingsStore.setState({ keepAliveCount: 1 })
    const { ui } = await entered()
    lose()
    ui.rerender(show(dashTab))
    expect(screen.queryByTestId('queued-message')).not.toBeNull() // still mounted
  }

  it('the minute runs', async () => {
    await hidden()
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('a dropped link starts it again', async () => {
    await hidden()
    await tick(40_000)
    await reconnect()
    changes()
    lose()
    await tick(59_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(1_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })
})

// after a sleep the evidence held may be the one from before it
describe('a sleep does not count towards the minute', () => {
  const sleep = () => vi.setSystemTime(Date.now() + 10 * 60_000)

  it.each([
    ['its own timer', () => {}],
    ['an ordinary update', () => changes()],
  ])('the first thing to run after it is %s, far past the due time: a full minute from then', async (_name, first) => {
    await entered()
    lose()
    sleep()
    first()
    if (_name === 'its own timer') await tick(60_000)
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('blocked when the minute ran out: a sleep after it is still seen', async () => {
    await entered()
    changes([], { queue_cut: true })
    lose()
    await tick(60_000)
    sleep()
    changes() // the block is gone in the first thing that runs on waking
    expect(mark()).toBe(t('deck.stage.unknown'))
    await tick(60_000)
    expect(mark()).toBe(t('deck.stage.not_delivered'))
  })

  it('a blocked minute that runs again draws nothing', async () => {
    await entered()
    changes([], { queue_cut: true })
    lose()
    let emits = 0
    const off = q().subscribe(() => { emits++ })
    await tick(60_000)
    off()
    expect(emits).toBe(0)
  })

  it('with no timer pending, an update long after restarts nothing', async () => {
    await sent() // seen on the queue: never `absent`, so no second minute
    lose()
    await tick(60_000)
    const at = q().entries()[0].lost!.at
    sleep()
    changes()
    expect(q().entries()[0].lost!.at).toBe(at)
  })

  it('「沒有送到」 reached before it stands', async () => {
    await undelivered()
    await typeAndSend()
    stages([{ client_msg_id: q().entries()[1].id, stage: 'entered', at: 1_070_000, entered_at: 1_070_000 }])
    lose()
    sleep()
    changes()
    expect(q().entries().map((e) => e.stage?.reason)).toEqual(['not_delivered', 'ledger_lost'])
  })
})

// the same conversation open in two panes: one item may not stand for a message in each
describe('two panes of one conversation', () => {
  const twin: Tab = { ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }), id: 't-session-2' }
  const twinPane = (twin.layout as { pane: { id: string } }).pane.id
  const qb = () => sendQueueFor(draftKey(twinPane, H, S), () => unboundSendPort(H, S))
  const stageOf = (queue: ReturnType<typeof q>) => queue.entries()[0]?.stage?.stage

  async function open() {
    useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab, [twin.id]: twin }, tabOrder: [sessionTab.id, twin.id] })
    useSessionViewStore.getState().setView(twin.id, twinPane, sessionBinding(H, CODE), 'deck')
    const ui = render(<><TabContent activeTab={sessionTab} allTabs={[sessionTab]} /><TabContent activeTab={twin} allTabs={[twin]} /></>)
    await tick(0)
    changes()
    return ui
  }
  async function send(box: number) {
    const input = screen.getAllByRole('textbox')[box]
    fireEvent.change(input, { target: { value: TEXT } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await tick(UNDO_MS)
  }
  const enter = (queue: ReturnType<typeof q>, at: number): Stage => ({ client_msg_id: queue.entries()[0].id, stage: 'entered', at, entered_at: at })

  it('one item for the two: both unsure; two items: one each', async () => {
    await open()
    await send(0)
    await send(1)
    stages([enter(q(), 1_001_000), enter(qb(), 1_003_000)])
    lose()
    changes([echo(1_004_000)])
    expect([stageOf(q()), stageOf(qb())]).toEqual(['unknown', 'unknown'])
    changes([echo(1_005_000)])
    expect([q().entries(), qb().entries()]).toEqual([[], []])
  })

  it('an item the other pane already claimed settles nothing here', async () => {
    await open()
    await send(0)
    stages([enter(q(), 1_001_000)])
    lose()
    changes([echo(1_004_000)])
    expect(q().entries()).toEqual([])
    await send(1)
    stages([enter(qb(), 1_003_000)])
    lose()
    expect(qb().entries()).toHaveLength(1)
    expect(stageOf(qb())).toBe('unknown')
  })

  /** The first pane's message is called `read` (the item not loaded) and leaves after its grace; then the ledger forgets it. */
  async function firstLeavesRead(over: Partial<Stage>) {
    stages([{ ...enter(q(), 1_001_000), stage: 'read', ...over }])
    await tick(READ_GRACE_MS)
    expect(q().entries()).toEqual([])
  }

  it('a row the other pane covers is not this one\'s', async () => {
    await open()
    await send(0)
    await send(1)
    stages([enter(q(), 1_001_000), enter(qb(), 1_003_000)])
    const late = { ...row, at: 1_004_000 } // after both Enters, so either could be its owner
    changes([], { queued: [late] })
    await firstLeavesRead({ queue_at: late.at })
    lose()
    expect(stageOf(qb())).toBe('unknown')
  })

  it('the item the other pane\'s message was read as is not this one\'s, loaded or not', async () => {
    await open()
    await send(0)
    await send(1)
    stages([enter(q(), 1_001_000), enter(qb(), 1_003_000)])
    await firstLeavesRead({ item_id: 'u1004000' })
    lose()
    changes([echo(1_004_000)])
    expect(qb().entries()).toHaveLength(1)
    expect(stageOf(qb())).toBe('unknown')
  })

  const closeFirst = (ui: Awaited<ReturnType<typeof open>>) => {
    ui.rerender(<>{false}<TabContent activeTab={twin} allTabs={[twin]} /></>)
    act(() => releasePane(paneId))
  }
  /** Both send; the second pane's message is entered and will be the one the ledger loses. */
  async function both() {
    const ui = await open()
    await send(0)
    await send(1)
    stages([enter(qb(), 1_003_000)])
    return { ui, a: q().entries()[0].id }
  }
  const pending = () => {
    const answer: { with: (r: Response) => void } = { with: () => {} }
    api.post.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer.with = resolve }))
    return answer
  }
  const reply = (body: object | string, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

  it('every pane gone and opened again: the old message still competes for its item', async () => {
    const ui = await open()
    await send(0)
    stages([enter(q(), 1_001_000)])
    lose()
    ui.unmount()
    act(() => { releasePane(twinPane); releasePane(paneId) }) // the message's pane is the last to go
    render(show(sessionTab))
    await tick(20_000)
    changes()
    await typeAndSend()
    stages([{ client_msg_id: q().entries()[0].id, stage: 'entered', at: 1_030_000, entered_at: 1_030_000 }])
    lose()
    changes([echo(1_031_000)])
    expect(q().entries().map((e) => e.stage?.stage)).toEqual(['unknown'])
  })

  it('another conversation in the same pane: what the old one left does not compete', async () => {
    const ui = await open()
    await send(0)
    stages([enter(q(), 1_001_000)])
    lose()
    ui.unmount()
    reads.session = 'bbbbbbbb-2222-4222-8222-222222222222'
    const q2 = () => sendQueueFor(draftKey(paneId, H, reads.session), () => unboundSendPort(H, reads.session))
    render(show(sessionTab))
    await tick(0)
    changes()
    await typeAndSend()
    stages([{ client_msg_id: q2().entries()[0].id, stage: 'entered', at: 1_003_000, entered_at: 1_003_000 }])
    lose()
    changes([echo(1_004_000)])
    expect(q2().entries()).toEqual([])
  })

  it.each([
    ['refused', { outcome: 'refused', reason: 'input_not_empty' }, 409, []],
    ['refused as busy, with nobody left to try again', { outcome: 'refused', reason: 'busy' }, 409, []],
    ['handed over', { outcome: 'handed', mode: 'fill' }, 200, ['unknown']],
    ['a 409 cut off before its body', '{"outc', 409, ['unknown']],
  ])('the answer after the pane left is %s', async (_name, body, status, left) => {
    const answer = pending()
    const { ui } = await both()
    lose()
    closeFirst(ui)
    answer.with(reply(body, status))
    await tick(0)
    changes([echo(1_004_000)])
    expect(qb().entries().map((e) => e.stage?.stage)).toEqual(left)
  })

  /** The first pane's message entered, the pane gone, then the daemon names its stage (no Enter time) and no other. */
  async function afterLeaving(stage: string) {
    const { ui, a } = await both()
    stages([enter(q(), 1_001_000)])
    closeFirst(ui)
    stages([{ client_msg_id: a, stage, at: 1_005_000 }], true) // a whole list: the second pane's message is lost with it
  }

  it('the daemon calls it failed after it left: out of the way', async () => {
    await afterLeaving('failed')
    changes([echo(1_004_000)])
    expect(qb().entries()).toEqual([])
  })

  // `recallAll` marks every queued one in the ledger, more than what actually came back
  it('the daemon calls it recalled after it left: it still competes', async () => {
    await afterLeaving('recalled')
    changes([echo(1_004_000)])
    expect(qb().entries().map((e) => e.stage?.stage)).toEqual(['unknown'])
  })

  it('a stage with no Enter time keeps the start it had', async () => {
    await afterLeaving('recalled')
    changes([echo(1_002_000), echo(1_004_000)])
    expect(qb().entries()).toEqual([])
  })

  it('an older id\'s `failed/busy` says nothing of the try still on its way', async () => {
    api.post.mockImplementationOnce(() => Promise.resolve(reply({ outcome: 'refused', reason: 'busy' }, 409)))
    pending()
    const ui = await open()
    await send(0)
    await tick(1_000) // the retry goes out
    await send(1)
    stages([enter(qb(), 1_003_000)])
    const { ids } = q().entries()[0]
    expect(ids).toHaveLength(2)
    closeFirst(ui)
    stages([{ client_msg_id: ids[0], stage: 'failed', at: 1_004_000, reason: 'busy' }], true)
    changes([echo(1_006_000)])
    expect(qb().entries().map((e) => e.stage?.stage)).toEqual(['unknown'])
  })

  it('a start the daemon gives after it left is used', async () => {
    pending()
    const { ui, a } = await both()
    closeFirst(ui)
    stages([{ client_msg_id: a, stage: 'entered', at: 1_001_000, entered_at: 1_001_000 }], true)
    changes([echo(1_002_000), echo(1_004_000)])
    expect(qb().entries()).toEqual([])
  })

  it('a row the daemon names after it left is its own', async () => {
    pending()
    const { ui, a } = await both()
    closeFirst(ui)
    // its row is the later one: by time alone it would be given the first
    const queued = [{ ...row, at: 1_004_000 }, { ...row, at: 1_006_000 }]
    changes([], { queued })
    stages([{ client_msg_id: a, stage: 'queued', at: 1_006_000, entered_at: 1_001_000, queue_at: 1_006_000 }], true)
    changes([echo(1_000_000, { id: 'x', text: 'other' })], { queued })
    expect(qb().entries()[0].stage).toMatchObject({ stage: 'queued', queue_at: 1_004_000 })
  })

  // the first pane's messages and what it owns outlive it, for as long as the other shows the conversation
  describe.each([
    ['closed', () => releasePane(paneId)],
    ['moved to another session', () => retireStaleSessions(paneId, H, 'another-session')],
  ])('the first pane %s', (_name, goes) => {
    const leave = (ui: Awaited<ReturnType<typeof open>>) => {
      ui.rerender(<>{false}<TabContent activeTab={twin} allTabs={[twin]} /></>)
      act(goes)
    }

    it('the item it claimed stays its own', async () => {
      const ui = await open()
      await send(0)
      stages([enter(q(), 1_001_000)])
      lose()
      changes([echo(1_004_000)])
      expect(q().entries()).toEqual([])
      await send(1)
      stages([enter(qb(), 1_003_000)])
      lose()
      leave(ui)
      changes([echo(1_004_000), echo(1_000_000, { id: 'x', text: 'other' })])
      expect(qb().entries()).toHaveLength(1)
      expect(stageOf(qb())).toBe('unknown')
    })

    it('its lost message still competes', async () => {
      const ui = await open()
      await send(0)
      await send(1)
      stages([enter(q(), 1_001_000), enter(qb(), 1_003_000)])
      lose()
      leave(ui)
      changes([echo(1_004_000)])
      expect(qb().entries()).toHaveLength(1)
      expect(stageOf(qb())).toBe('unknown')
    })

    it('a message still going out competes too', async () => {
      api.post.mockImplementationOnce(() => new Promise<Response>(() => {}))
      const ui = await open()
      await send(0)
      await send(1)
      stages([enter(qb(), 1_003_000)])
      lose()
      leave(ui)
      changes([echo(1_004_000)])
      expect(stageOf(qb())).toBe('unknown')
    })

    it('one waiting to retry a busy refusal was never sent: it does not', async () => {
      api.post.mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({ outcome: 'refused', reason: 'busy' }), { status: 409 })))
      const ui = await open()
      await send(0)
      leave(ui)
      await send(0)
      stages([enter(qb(), 1_003_000)])
      lose()
      changes([echo(1_004_000)])
      expect(qb().entries()).toEqual([])
    })
  })
})

describe('a message that left without an answer', () => {
  it.each([['kept', false], ['removed', true]])('one refused and sent again never competes (%s)', async (_name, removed) => {
    api.post.mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({ outcome: 'refused', reason: 'input_not_empty' }), { status: 409 })))
    render(show(sessionTab))
    await tick(0)
    changes()
    await typeAndSend()
    const [old] = q().entries()
    expect(old.state).toBe('failed')
    act(() => { q().resend(old.id) })
    await tick(UNDO_MS)
    if (removed) act(() => { q().dismiss(old.id) })
    const id = q().entries()[q().entries().length - 1].id
    stages([{ client_msg_id: id, stage: 'entered', at: 1_003_000, entered_at: 1_003_000 }])
    lose()
    changes([echo(1_004_000)])
    expect(q().entries().filter((e) => e.id === id)).toEqual([])
  })

  /** Two of one text from one pane, both lost. */
  async function pair(seen?: () => void) {
    const ui = render(show(sessionTab))
    await tick(0)
    changes()
    await typeAndSend()
    await typeAndSend()
    const ids = q().entries().map((e) => e.id)
    stages(ids.map((id, i) => ({ client_msg_id: id, stage: 'entered', at: 1_001_000 + i * 2000, entered_at: 1_001_000 + i * 2000 })))
    seen?.()
    lose()
    return { ui, ids }
  }
  const dismissFirst = () => act(() => { fireEvent.click(screen.getAllByRole('button', { name: t('deck.send.dismiss') })[0]) })
  const other = echo(1_000_000, { id: 'x', text: 'other' })
  const left = () => q().entries().map((e) => e.stage?.stage)

  it('removed by the person: the other one of its text does not take its item', async () => {
    await pair()
    changes([echo(1_004_000)])
    expect(left()).toEqual(['unknown', 'unknown'])
    dismissFirst()
    changes([echo(1_004_000), other])
    expect(left()).toEqual(['unknown'])
  })

  it('the daemon calls it read, naming its item: out of the way, and the item stays its own', async () => {
    const { ids } = await pair()
    changes([echo(1_004_000)])
    dismissFirst()
    stages([{ client_msg_id: ids[0], stage: 'read', at: 1_005_000, item_id: 'u1004000' }])
    lose() // the ledger forgets it again: it must not come back
    await tick(60_000)
    expect(left()).toEqual(['failed'])
  })

  it('the daemon calls it read with no item named: out of the way', async () => {
    const { ids } = await pair()
    dismissFirst()
    stages([{ client_msg_id: ids[0], stage: 'read', at: 1_005_000 }])
    lose()
    changes([echo(1_004_000)])
    expect(q().entries()).toEqual([])
  })

  it('an item carries its id: out of the way', async () => {
    const { ids } = await pair()
    dismissFirst()
    changes([echo(1_002_000, { client_msg_id: ids[0] })])
    changes([echo(1_004_000)])
    expect(q().entries()).toEqual([])
  })

  it('its queue row stays its own: the other one has the second row', async () => {
    const queued = [row, { ...row, at: 1_004_000 }]
    await pair(() => changes([], { queued }))
    expect(left()).toEqual(['queued', 'queued'])
    dismissFirst()
    changes([other], { queued })
    expect(left()).toEqual(['queued'])
  })
})

// deck-send-lingering P3: what the pane hands the driver for a remembered send-now (`linked`), through the real pane.
describe('a remembered send-now after a reconnect', () => {
  it.each([['no', 1], ['yes', 0]] as const)('stages support %s: run %i times before the ledger is sent whole', async (support, runs) => {
    useUnattendedStore.getState().setStagesSupport(H, support)
    render(show(sessionTab))
    await tick(0)
    changes()
    await typeAndSend()
    const id = q().entries()[0].id
    if (support === 'yes') stages([{ client_msg_id: id, stage: 'queued', at: 1_002_000 }])
    await reconnect()
    changes([], { queued: [row] })
    const run = vi.fn(() => new Promise<never>(() => {}))
    await act(async () => { q().sendNow(run) })
    expect(run).toHaveBeenCalledTimes(runs)
    if (support === 'no') return
    stages([{ client_msg_id: id, stage: 'queued', at: 1_002_000 }], true)
    await tick(0)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

