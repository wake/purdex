// When and what the send queue writes into the main process's memory, and that a request waits for it only where it may (#4554, spec §7).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { UNDO_MS, clearAllSendQueues, releaseSendQueues, retireSendQueues } from './send-queue'
import { byId, deferred, fakeMain, held, heldEntry, openPage, st } from './send-queue-main-memory.fixture'
import { departedOf, recordDeparted } from './send-queue-departed'
import { terminalAdapter } from './terminal-adapter'
import type { SubmitTarget, SendPort } from './send'
import { pinnedHostFetch } from '../host-api'
import { outcomeMessage, type SendOutcome } from './send'
import { useNexHostStore } from '../../stores/useNexHostStore'

vi.mock('../host-api', () => ({ pinnedHostFetch: vi.fn(), agentUploadToPath: vi.fn() }))

let main: ReturnType<typeof fakeMain>
const flush = () => vi.advanceTimersByTimeAsync(0)
const lastPut = () => main.put.mock.calls.at(-1)!

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); main = fakeMain(); main.install(); vi.mocked(pinnedHostFetch).mockReset() })
afterEach(() => { clearAllSendQueues(); main.uninstall(); vi.useRealTimers() })

/** A message out of the send buffer, its request waiting for the write's reply (which is held). */
async function waiting(o: Parameters<typeof openPage>[0] = {}) {
  const p = openPage(o)
  await flush()
  const reply = deferred<boolean>()
  main.put.mockImplementationOnce((...args) => { main.putNow(...args); return reply.promise })
  const id = p.q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  return { ...p, reply, id }
}

describe('stored before sent', () => {
  it('no request until the write is answered, and the message is stored as `sending` by then', async () => {
    const w = await waiting()
    expect(w.calls).toHaveLength(0)
    expect(main.held().map((e) => [e.id, e.state])).toEqual([[w.id, 'sending']])
    w.reply.resolve(true)
    await flush()
    expect(w.calls).toHaveLength(1)
  })

  it('a write with no reply holds the request 500 ms, and it goes once', async () => {
    const w = await waiting()
    await vi.advanceTimersByTimeAsync(499)
    expect(w.calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(w.calls).toHaveLength(1)
    w.reply.resolve(true)
    await flush()
    expect(w.calls).toHaveLength(1)
  })

  it.each([
    ['refused', (r: ReturnType<typeof deferred<boolean>>) => r.resolve(false)],
    ['failed', (r: ReturnType<typeof deferred<boolean>>) => r.reject(new Error('x'))],
  ])('a write that is %s lets it go, once', async (_n, answer) => {
    const w = await waiting()
    answer(w.reply)
    await vi.advanceTimersByTimeAsync(1000)
    expect(w.calls).toHaveLength(1)
  })

  it('a send during the read waits for it; both the forgotten and the new one are stored', async () => {
    main.putNow('old', '|h|s', held([heldEntry('a')]), [])
    const read = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => read.promise)
    const p = openPage()
    const b = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(p.calls).toHaveLength(0)
    expect(main.put).not.toHaveBeenCalled()
    read.resolve(main.takeNow('new', '|h|s'))
    await flush()
    expect(p.calls).toHaveLength(1)
    expect(main.held().map((e) => e.id).sort()).toEqual(['a', b].sort())
  })

  it('a port that cannot pin is called at once, read or no read', async () => {
    main.take.mockImplementationOnce(() => new Promise(() => {}))
    const p = openPage({ pinned: false })
    p.q.enqueue('hi')
    vi.advanceTimersByTime(UNDO_MS)
    expect(p.calls).toHaveLength(1)
  })

  it('without the methods a port that can pin is called at once', async () => {
    main.uninstall()
    const p = openPage()
    p.port.pin = vi.fn(() => p.port)
    p.q.enqueue('hi')
    vi.advanceTimersByTime(UNDO_MS)
    expect(p.calls).toHaveLength(1)
    expect(p.port.pin).not.toHaveBeenCalled()
  })

  it.each([
    ['the pane closes', () => releaseSendQueues((k) => k.startsWith('p1|'))],
    ['the pane shows another session', () => retireSendQueues((k) => k.startsWith('p1|'))],
  ])('when %s during the wait the request still goes once, and its answer is kept', async (_n, leave) => {
    const w = await waiting()
    leave()
    w.reply.resolve(true)
    await flush()
    expect(w.calls).toHaveLength(1)
    w.calls[0].resolve({ kind: 'accepted' })
    await flush()
    expect(departedOf('|h|s')!.entries.map((e) => [e.id, e.state])).toEqual([[w.id, 'sent']])
    expect(main.held().map((e) => [e.id, e.state])).toEqual([[w.id, 'sent']])
  })
})

describe('the terminal\'s target', () => {
  let target: SubmitTarget | null
  beforeEach(() => {
    target = { code: 'c1', instance: 'i1' }
    vi.mocked(pinnedHostFetch).mockResolvedValue(new Response(JSON.stringify({ outcome: 'handed' })))
    // A daemon KNOWN not to declare `sessions.named_owner.v1`: only there does `expected_session_id` say the queue asked for the same session (#4635).
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: [] } } } as never)
  })
  afterEach(() => { useNexHostStore.setState({ byHost: {} }) })
  const port = () => terminalAdapter('h', 's', 'c1', () => target).port()
  const sent = () => {
    const [, path, init] = vi.mocked(pinnedHostFetch).mock.calls[0]
    return { path, ...JSON.parse(String(init!.body)) }
  }
  async function after(act: () => void) {
    const w = await waiting({ port: port() })
    act()
    w.reply.resolve(true)
    await flush()
    return sent()
  }

  it('is the one of the moment the wait began when it changes', async () => {
    expect(await after(() => { target = { code: 'c2', instance: 'i2' } })).toMatchObject({ path: '/api/sessions/c1/submit', expected_tmux_instance: 'i1' })
  })

  it('is still that one when the pane is gone', async () => {
    expect(await after(() => { target = null })).toMatchObject({ path: '/api/sessions/c1/submit', expected_tmux_instance: 'i1' })
  })

  it.each([[249, false], [251, true]])('after a wait of %i ms with the queue still there, asks for the same session: %s', async (ms, asked) => {
    const w = await waiting({ port: port() })
    await vi.advanceTimersByTimeAsync(ms)
    w.reply.resolve(true)
    await flush()
    expect('expected_session_id' in sent()).toBe(asked)
  })

  it('asks for the same session when the queue left during the wait', async () => {
    expect(await after(() => retireSendQueues(() => true))).toMatchObject({ expected_session_id: 's' })
  })

  it('sends what it sends today when the queue stayed', async () => {
    expect(await after(() => {})).not.toHaveProperty('expected_session_id')
  })
})

describe('the pane\'s owner is not the conversation shown', () => {
  /** A port of a pane whose daemon picked another Claude: a submit that asks for the same session is refused. */
  function otherOwner() {
    const submit = vi.fn(async (_text: string, _id: string, o?: { sameSession?: true }): Promise<SendOutcome> =>
      o?.sameSession ? { kind: 'refused', reason: 'owner_changed', status: 409 } : { kind: 'handed', mode: 'fill' })
    const port: SendPort = { submit, interrupt: async () => ({ kind: 'accepted' }) }
    port.pin = () => port
    return { port, submit }
  }
  async function after(ms: number) {
    const o = otherOwner()
    const w = await waiting({ port: o.port })
    await vi.advanceTimersByTimeAsync(ms)
    w.reply.resolve(true)
    await flush()
    return { ...w, submit: o.submit }
  }

  it('a short wait sends as it does today', async () => {
    const w = await after(0)
    expect(w.q.entries().map((e) => e.state)).toEqual(['sent'])
  })

  it('after a long wait the refusal leaves the message in the queue as failed, says why, and it can be sent again', async () => {
    const w = await after(300)
    const [e] = w.q.entries()
    expect([e.id, e.state]).toEqual([w.id, 'failed'])
    expect(outcomeMessage(e.outcome!).key).toBe('deck.send.refused.owner_changed')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(w.submit).toHaveBeenCalledTimes(1) // nothing resends it by itself
    expect(w.q.entries()).toHaveLength(1)
    expect(w.q.resend(w.id)).toBeTruthy()
  })
})

describe('what is written', () => {
  /** Handed to Claude Code and listed in the ledger as queued. */
  async function queued() {
    const p = openPage()
    await flush()
    const id = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    p.calls[0].resolve({ kind: 'handed', mode: 'fill' })
    await flush()
    p.see(byId(st(id, 'queued', { entered_at: 1_001_000 })))
    await flush()
    return { ...p, id }
  }

  it('a settled message is deleted, and an unchanged state is not sent again', async () => {
    const p = await queued()
    const writes = main.put.mock.calls.length
    p.see(byId(st(p.id, 'queued', { entered_at: 1_001_000 })))
    p.see(byId(st(p.id, 'queued', { entered_at: 1_001_000 })))
    expect(main.put.mock.calls).toHaveLength(writes)
    p.see(byId(st(p.id, 'recalled')))
    expect(lastPut()[2]).toEqual({ entries: [], owned: [], spent: [] })
    expect(main.held()).toEqual([])
  })

  it('what a judgement takes off the remembered ones is written, with no change of the queue', async () => {
    const p = openPage()
    await flush()
    record([heldEntry('a')])
    p.q.setStagesMode(false)
    p.q.setStagesMode(true)
    p.see(byId(st('a', 'read', { item_id: 'u1' })))
    expect(main.held()).toEqual([])
  })

  it('a text over the limit is left out, the rest is written', async () => {
    const p = openPage()
    await flush()
    const ids = ['x'.repeat(1_000_001), 'hi'].map((t) => p.q.enqueue(t))
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    p.calls[0].resolve({ kind: 'unknown' })
    await flush()
    expect(main.held().map((e) => e.id)).toEqual([ids[1]])
  })

  const record = (entries: Parameters<typeof recordDeparted>[1], owned: string[] = []) => recordDeparted('|h|s', entries, owned)

  it('an owned id over the limit is left out, the rest is written', async () => {
    const p = openPage()
    await flush()
    record([heldEntry('a')], ['i'.repeat(257), 'u1'])
    p.q.setStagesMode(false)
    expect(lastPut()[2]).toMatchObject({ entries: [{ id: 'a' }], owned: ['u1'] })
  })

  it('only the 50 newest by start', async () => {
    const p = openPage()
    await flush()
    record(Array.from({ length: 51 }, (_, i) => heldEntry(`m${i}`, {}, 900_000 + ((i + 7) % 51))))
    p.q.setStagesMode(false)
    const sent = lastPut()[2].entries.map((e) => e.id)
    expect(sent).toHaveLength(50)
    expect(sent).not.toContain('m44') // (44 + 7) % 51 = 0: the oldest
  })

  it('after the queue left and after the answer that came later', async () => {
    const p = openPage({ pinned: false })
    await flush()
    const id = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    const before = main.put.mock.calls.length
    releaseSendQueues(() => true)
    expect(main.put.mock.calls.length).toBe(before) // what is stored is the same
    p.calls[0].resolve({ kind: 'unknown' })
    await flush()
    expect(main.held().map((e) => [e.id, e.state])).toEqual([[id, 'maybe']])
  })

  it('a refusal that comes after the queue left deletes the copy', async () => {
    const p = openPage({ pinned: false })
    await flush()
    p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    retireSendQueues(() => true)
    p.calls[0].resolve({ kind: 'refused', reason: 'generation', status: 409 })
    await flush()
    expect(main.held()).toEqual([])
  })

  it('a message waiting to retry a busy refusal is not stored', async () => {
    const p = openPage({ pinned: false })
    await flush()
    p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    p.calls[0].resolve({ kind: 'refused', reason: 'busy', status: 429 })
    await flush()
    expect(main.held()).toEqual([])
    releaseSendQueues(() => true)
    expect(main.held()).toEqual([])
  })
})
