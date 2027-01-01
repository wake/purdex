// spa/src/hooks/useSendQueueDriver.full.test.tsx — deck-send-lingering P1c (C1): after a cursor resume the daemon sends its whole ledger (`full: true`).
// The real store, the real driver and the real queue: a message the list no longer has stops being 「在佇列」.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { useSendQueueDriver } from './useSendQueueDriver'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../lib/conversations/send-queue'
import { draftKey } from '../lib/conversations/draft-memory'
import { BACKOFF_START_MS, resetConversationStore, selectConversation, useConversationStore } from '../stores/useConversationStore'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import { useI18nStore } from '../stores/useI18nStore'
import { DeckView } from '../components/deck/DeckView'
import type { SendOutcome, SendPort } from '../lib/conversations/send'
import type { ConversationSocketOptions } from '../lib/conversations/ws'
import type { ConversationItem, Frame, Increment, Snapshot, Stage } from '../lib/conversations/types'

HTMLElement.prototype.scrollTo = function () {} as never

const api = vi.hoisted(() => ({ snapshot: vi.fn(), increment: vi.fn() }))
vi.mock('../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../lib/conversations/api')>()),
  fetchConversationSnapshot: api.snapshot,
  fetchConversationIncrement: api.increment,
}))
const socks = vi.hoisted(() => ({ list: [] as ConversationSocketOptions[] }))
vi.mock('../lib/conversations/ws', () => ({
  openConversationSocket: (opts: ConversationSocketOptions) => { socks.list.push(opts); return { close: () => {} } },
}))

const S = 'aaaaaaaa-1111-4111-8111-111111111111'
const KEY = draftKey('p', 'h', S)
const header = { title: 't', status: 'running', backend: 'terminal', live: true }
const snap: Snapshot = {
  conversation: { key: { host_id: 'h', provider: 'claude', session_id: S }, backend: 'terminal', provider: 'claude', title: 't', status: 'running', capabilities: { send: 'keys' }, turns: [] },
  header, window: { first_index: 0, last_index: 0, total_turns: 0, has_more_before: false }, cursor: 'e:1',
}
const incr = (cursor: string): Increment => ({ changes: [], header, cursor })
let answer: SendOutcome
const port: SendPort = {
  submit: () => Promise.resolve(answer),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const NO_ITEMS: ConversationItem[] = []

function Pane() {
  const entry = useConversationStore(selectConversation('h', S))
  useSendQueueDriver('p', 'h', S, NO_ITEMS, undefined, entry?.doc.stages)
  return entry ? <DeckView paneId="p" hostId="h" sessionId={S} onSwitchToTerminal={() => {}} entry={entry} /> : null
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000)
  answer = { kind: 'handed', mode: 'fill' }
  socks.list = []
  api.snapshot.mockReset().mockResolvedValue(snap)
  api.increment.mockReset().mockResolvedValue({ kind: 'changes', increment: incr('e:2') })
  resetConversationStore(); useUnattendedStore.getState().reset()
})
afterEach(() => { cleanup(); resetConversationStore(); vi.useRealTimers(); clearAllSendQueues(); useUnattendedStore.getState().reset() })

let seq = 0
const frame = (type: string, value: unknown) => act(() => { socks.list[socks.list.length - 1].onFrame({ type, seq: ++seq, value } as Frame) })
const stages = (list: Stage[], full?: boolean) => frame('conversation.stages', { stages: list, ...(full ? { full } : {}) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const t = (key: string) => useI18nStore.getState().t(key)
const mark = () => screen.getByTestId('stage-mark').textContent
const buttons = () => Array.from(screen.getByTestId('queued-message').querySelectorAll('button'), (b) => b.textContent)

/** A message sent on a connected pane, on a host with stages. */
async function sendOne() {
  const q = sendQueueFor(KEY, () => port)
  render(<Pane />)
  act(() => { useConversationStore.getState().acquire('h', S); useUnattendedStore.getState().setStagesSupport('h', 'yes') })
  await tick(0)
  let id = ''
  act(() => { id = q.enqueue('hello there') })
  await tick(UNDO_MS)
  return { q, id }
}

/** A message handed over and reported `queued` on the first connection. */
async function queued() {
  const { q, id } = await sendOne()
  const st: Stage = { client_msg_id: id, stage: 'queued', at: 1_002_000, entered_at: 1_001_000, queue_at: 1_002_000 }
  frame('conversation.changes', incr('e:1'))
  stages([st])
  expect(mark()).toBe(t('deck.stage.queued'))
  return { q, st }
}

/** The stream drops and resumes from the held cursor: the increment frame, as the daemon sends it before the stages. */
async function resume() {
  const before = socks.list.length
  act(() => { socks.list[before - 1].onClose({ gap: false, failed: false }) })
  await tick(BACKOFF_START_MS + 1)
  expect(socks.list).toHaveLength(before + 1)
  expect(socks.list[before].cursor).toBe('e:2')
  seq = 0
  frame('conversation.changes', incr('e:3'))
}

const other: Stage = { client_msg_id: 'another-device', stage: 'queued', at: 1_002_000 }

describe('a resumed stream and the full stage list', () => {
  it.each([['an empty list', [] as Stage[]], ['a list of other ids', [other]]])('%s: the message stops being 「在佇列」 at once, without any timer: 「不確定有沒有送到」 (ledger_lost)', async (_name, list) => {
    const { q } = await queued()
    await resume()
    expect(mark()).toBe(t('deck.stage.queued')) // the increment alone says nothing about it
    stages(list, true)
    expect(q.entries()[0]).toMatchObject({ state: 'maybe', stage: { stage: 'unknown', reason: 'ledger_lost' } })
    expect(mark()).toBe(t('deck.stage.unknown'))
    expect(buttons()).toEqual([t('deck.send.resend'), t('deck.send.dismiss')])
  })

  it('a refusal the App already knows keeps its reason and 「再試一次」', async () => {
    answer = { kind: 'refused', reason: 'input_not_empty', status: 409 }
    const { q, id } = await sendOne()
    frame('conversation.changes', incr('e:1'))
    stages([{ client_msg_id: id, stage: 'failed', at: 1_002_000, reason: 'input_not_empty' }])
    await resume()
    stages([], true)
    expect(q.entries()[0]).toMatchObject({ state: 'failed', stage: { stage: 'failed', reason: 'input_not_empty' } })
    expect(screen.getByTestId('queued-message')).toHaveTextContent(t('deck.send.refused.input_not_empty'))
    expect(buttons()).toEqual([t('deck.to_terminal'), t('deck.send.retry'), t('deck.send.dismiss')])
  })

  it('a full list that still has it leaves it 「在佇列」, however long after', async () => {
    const { q, st } = await queued()
    await resume()
    stages([{ ...st }, other], true)
    await tick(10 * 60_000)
    expect(q.entries()[0]).toMatchObject({ state: 'sent', stage: { stage: 'queued' } })
    expect(mark()).toBe(t('deck.stage.queued'))
  })

  it('a frame without `full` is only the changes: an id it does not mention is kept', async () => {
    const { q } = await queued()
    await resume()
    stages([other])
    expect(Object.keys(selectConversation('h', S)(useConversationStore.getState())!.doc.stages)).toHaveLength(2)
    expect(q.entries()[0]).toMatchObject({ state: 'sent', stage: { stage: 'queued' } })
    expect(mark()).toBe(t('deck.stage.queued'))
  })
})
