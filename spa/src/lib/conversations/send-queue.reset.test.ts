// deck-send-lingering P2b: what a refusal of the typed route carries, who may be offered a reset, and the reset resend through the real port.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues, sendQueueFor, releaseSendQueues } from './send-queue'
import { typedSendPort, type SendOutcome } from './send'
import { actionsOf } from './send-refusal'
import { conversationOf, departedOf } from './send-queue-departed'
import { useNexHostStore } from '../../stores/useNexHostStore'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../host-api', () => ({ pinnedHostFetch: fetchMock }))

const SID = '11111111-2222-4333-8444-555555555555'
const INPUT = '  zq-synthetic-draft\n  第二行  '
const answer = (status: number, body: unknown) => () => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))
const refusedBody = (reason: string, over: object = {}) => ({ outcome: 'refused', reason, error: reason, ...over })
const port = () => typedSendPort('h', SID, () => ({ code: 'dev001', instance: 'g1' }))
const paths = () => fetchMock.mock.calls.map((c) => c[1] as string)
const bodyOf = (i: number) => JSON.parse(fetchMock.mock.calls[i][2].body)
const tick = (ms = UNDO_MS) => vi.advanceTimersByTimeAsync(ms)

// A daemon KNOWN not to declare `sessions.named_owner.v1`: only there does `expected_session_id` still say a caller asked for the same session (#4635).
beforeEach(() => { vi.useFakeTimers(); fetchMock.mockReset(); useNexHostStore.setState({ byHost: { h: { daemonCapabilities: [] } } } as never) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues(); useNexHostStore.setState({ byHost: {} }) })

async function refusedOnce(reason = 'input_not_empty', over: object = { input: INPUT }) {
  fetchMock.mockImplementation(answer(409, refusedBody(reason, over)))
  const q = new SendQueue(port())
  const id = q.enqueue('hi')
  await tick()
  return { q, id }
}

describe('the answer of the typed route', () => {
  it('carries the composer text word for word, and that it was cut', async () => {
    const { q } = await refusedOnce('input_not_empty', { input: INPUT, input_truncated: true })
    expect(q.entries()[0].outcome).toEqual({ kind: 'refused', reason: 'input_not_empty', status: 409, input: INPUT, inputTruncated: true })
  })
})

describe('who is offered a reset', () => {
  const o = (reason: string, over: object = {}) => ({ kind: 'refused', reason, status: 409, ...over }) as Extract<SendOutcome, { kind: 'refused' }>
  it.each([
    ['input_not_empty with the text', o('input_not_empty', { input: INPUT }), true, { expectedInput: INPUT }],
    ['pane_busy', o('pane_busy'), true, {}],
    ['no capability or no conversation id', o('input_not_empty', { input: INPUT }), false, undefined],
    ['input_not_empty without the text', o('input_not_empty'), true, undefined],
    ['a cut text', o('input_not_empty', { input: INPUT, inputTruncated: true }), true, undefined],
    ['an attachment', o('input_has_attachment', { input: '[Image #1]' }), true, undefined],
    ['a dialog', o('dialog_open'), true, undefined],
    ['an unknown reason', o('pane_mismatch'), true, undefined],
  ])('%s', (_n, outcome, can, want) => {
    expect(actionsOf(outcome, can).reset).toEqual(want)
  })
})

describe('a reset resend', () => {
  it('posts /submit-reset with the shown text and the conversation id', async () => {
    const { q, id } = await refusedOnce()
    fetchMock.mockImplementation(answer(200, { outcome: 'handed', mode: 'fill' }))
    q.resend(id, { expectedInput: INPUT })
    await tick(0)
    expect(paths()[1]).toBe('/api/sessions/dev001/submit-reset')
    expect(bodyOf(1)).toMatchObject({ text: 'hi', expected_input: INPUT, expected_session_id: SID, expected_tmux_instance: 'g1' })
  })

  it('a busy answer is retried on /submit-reset with the same parameters', async () => {
    const { q, id } = await refusedOnce()
    fetchMock.mockImplementationOnce(answer(429, refusedBody('busy'))).mockImplementation(answer(200, { outcome: 'handed', mode: 'fill' }))
    q.resend(id, { expectedInput: INPUT })
    await tick(1000)
    expect(paths().slice(1)).toEqual(['/api/sessions/dev001/submit-reset', '/api/sessions/dev001/submit-reset'])
    expect(bodyOf(2)).toMatchObject({ expected_input: INPUT, expected_session_id: SID })
  })

  it.each([404, 403])('a %i is a refusal to run, never a fall back to /submit', async (status) => {
    const { q, id } = await refusedOnce('pane_busy', {})
    fetchMock.mockImplementation(answer(status, status === 404 ? '404 page not found\n' : { error: 'forbidden' }))
    q.resend(id, {})
    await tick(60_000)
    expect(paths().slice(1)).toEqual(['/api/sessions/dev001/submit-reset'])
    expect(bodyOf(1)).not.toHaveProperty('expected_input')
    expect(q.entries()[1].state).toBe('failed')
  })

  it('refused again: the new entry has the new text, and a plain retry after it does not reset', async () => {
    const { q, id } = await refusedOnce()
    fetchMock.mockImplementationOnce(answer(409, refusedBody('input_not_empty', { input: 'newer' }))).mockImplementation(answer(200, { outcome: 'handed' }))
    const second = q.resend(id, { expectedInput: INPUT })!
    await tick(0)
    expect(q.entries()[1].outcome).toMatchObject({ input: 'newer' })
    q.resend(second)
    await tick(0)
    expect(paths()[2]).toBe('/api/sessions/dev001/submit')
    expect(bodyOf(2)).not.toHaveProperty('expected_input')
  })
})

describe('the composer text does not outlive the bubble that shows it', () => {
  it('a superseded entry drops it', async () => {
    const { q, id } = await refusedOnce()
    fetchMock.mockImplementation(answer(200, { outcome: 'handed' }))
    q.resend(id)
    await tick(0)
    expect(JSON.stringify(q.entries())).not.toContain('zq-synthetic-draft')
  })

  it('a dismissed or departed one leaves no copy', async () => {
    const KEY = 'p|h|s'
    fetchMock.mockImplementation(answer(409, refusedBody('input_not_empty', { input: INPUT })))
    const q = sendQueueFor(KEY, port)
    const a = q.enqueue('one')
    await tick()
    const b = q.enqueue('two')
    await tick()
    q.resend(b)
    await tick(0)
    q.dismiss(a)
    releaseSendQueues(() => true)
    expect(JSON.stringify(departedOf(conversationOf(KEY))?.entries)).not.toContain('zq-synthetic-draft')
  })
})

describe('a press to send again stays on this conversation', () => {
  it('the first send does not name it; 「再試一次」 and its busy retry do', async () => {
    const { q, id } = await refusedOnce('owner_changed', {})
    expect(bodyOf(0)).not.toHaveProperty('expected_session_id')
    fetchMock.mockImplementationOnce(answer(429, refusedBody('busy'))).mockImplementation(answer(200, { outcome: 'handed' }))
    q.resend(id)
    await tick(1000)
    expect([bodyOf(1).expected_session_id, bodyOf(2).expected_session_id]).toEqual([SID, SID])
  })
})

describe('the reset parameters go with the request', () => {
  const KEY = 'p|h|s'
  async function reset(reply: () => Promise<Response>) {
    fetchMock.mockImplementation(answer(409, refusedBody('input_not_empty', { input: INPUT })))
    const q = sendQueueFor(KEY, port)
    const id = q.enqueue('hi')
    await tick()
    fetchMock.mockImplementation(reply)
    q.resend(id, { expectedInput: INPUT })
    await tick(0)
    return q
  }

  it.each([
    ['sent', answer(200, { outcome: 'handed' })],
    ['maybe', answer(504, {})],
  ])('answered %s: neither the entry nor its departed copy holds the text', async (state, reply) => {
    const q = await reset(reply)
    expect(q.entries()[1].state).toBe(state)
    expect(JSON.stringify(q.entries())).not.toContain('zq-synthetic-draft')
    releaseSendQueues(() => true)
    expect(JSON.stringify(departedOf(conversationOf(KEY)))).not.toContain('zq-synthetic-draft')
  })

  it('left before the answer: the departed copy holds none of it', async () => {
    await reset(() => new Promise(() => {}))
    releaseSendQueues(() => true)
    expect(departedOf(conversationOf(KEY))!.entries).toHaveLength(1)
    expect(JSON.stringify(departedOf(conversationOf(KEY))!.entries)).not.toContain('zq-synthetic-draft')
  })
})
