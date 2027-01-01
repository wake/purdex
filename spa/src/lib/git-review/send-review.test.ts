import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { bindAdapter, clearAllAdapters, forgetAdaptersWhere, type DeckAdapter } from '../conversations/deck-adapter'
import { draftKey } from '../conversations/draft-memory'
import type { SendOutcome, SendPort } from '../conversations/send'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { STORAGE_KEYS } from '../storage'
import { FakeLockManager, navigatorWithLocks } from '../storage/__tests__/fake-web-locks'
import { reviewWritesInFlight, sendFeedback, sendReview, subscribeReviewSend, useReviewSend } from './send-review'

const SID = 's1', HOST = 'h', PANE = 'p1'
const KEY = draftKey(PANE, HOST, SID)
const flush = () => new Promise((r) => setTimeout(r, 0))
const st = () => useReviewCommentsStore.getState()
const list = () => st().byConversation[SID]?.comments ?? []
const sentAtInStorage = (id: string) => JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_COMMENTS) ?? '{"state":{"byConversation":{}}}').state.byConversation[SID]?.comments.find((c: { id: string }) => c.id === id)?.sentAt

type Call = { text: string; id: string; o?: { sameSession?: true }; answer: (o: SendOutcome) => void; fail: (e: unknown) => void; sentAtThen: number | undefined }
let calls: Call[]

function bind(): DeckAdapter {
  const port: SendPort = {
    interrupt: async () => ({ kind: 'accepted' }),
    submit: (text, id, o) => new Promise<SendOutcome>((answer, fail) => { calls.push({ text, id, o, answer, fail, sentAtThen: sentAtInStorage(list()[0]?.id ?? '') }) }),
  }
  const adapter: DeckAdapter = { kind: 'terminal', canSend: () => true, recall: false, port: () => port, upload: null }
  bindAdapter(KEY, adapter)
  return adapter
}

/** Saved comments, each big enough to need a message of its own (2000 bytes). */
function comments(n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const id = st().open(SID, `f${i}.go`, 1, 'q')
    st().setDraft(SID, id, 'x'.repeat(2000))
    st().save(SID, id)
    return id
  })
}
const start = () => sendReview({ paneKey: PANE, hostId: HOST, sessionId: SID, lineOf: (c) => c.line })
const ok: SendOutcome = { kind: 'handed', mode: 'fill' }

beforeEach(() => {
  localStorage.clear()
  useReviewCommentsStore.setState({ byConversation: {} })
  clearAllAdapters()
  calls = []
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('one send', () => {
  it('writes sentAt before it submits, asks for the same conversation, and marks every comment of the message', async () => {
    const [a] = comments(1)
    bind()
    const p = start()
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0].o).toEqual({ sameSession: true })
    expect(calls[0].sentAtThen).toBeTypeOf('number')
    expect(sentAtInStorage(a)).toBeTypeOf('number')
    calls[0].answer(ok)
    await p
    expect(list()[0].sentAt).toBeTypeOf('number')
  })

  it('does nothing for a conversation with no adapter bound, and says so', async () => {
    comments(1)
    await start()
    expect(list()[0].sentAt).toBeUndefined()
    const { result } = renderHook(() => useReviewSend(SID))
    expect(result.current.note?.outcome).toEqual({ kind: 'rejected', status: 0, code: 'unbound' })
  })

  it('leaves out comments that are open for editing, already sent, or empty', async () => {
    const [a, b, c] = comments(3)
    st().edit(SID, b)
    st().markSent(SID, [c], 1)
    bind()
    const p = start()
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toContain('f0.go')
    expect(calls[0].text).not.toContain('f1.go')
    calls[0].answer(ok)
    await p
    expect(a).toBeTruthy()
  })

  it('storage that refuses the mark: nothing is submitted, and the comment is still unsent', async () => {
    comments(1)
    bind()
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    await start()
    full.mockRestore()
    expect(calls).toHaveLength(0)
    expect(list()[0].sentAt).toBeUndefined()
    const { result } = renderHook(() => useReviewSend(SID))
    expect(result.current.sending).toBe(false)
    expect(result.current.note?.outcome).toEqual({ kind: 'rejected', status: 0, code: 'storage' })
  })

  it('a second press while one is running does nothing', async () => {
    comments(1)
    bind()
    const p = start()
    void start()
    await flush()
    expect(calls).toHaveLength(1)
    calls[0].answer(ok)
    await p
  })
})

describe('what each outcome means', () => {
  // A new kind makes this fail to compile until it is placed.
  const classes = {
    accepted: 'go on', handed: 'go on',
    refused: 'not sent', no_instance: 'not sent', dropped: 'not sent', busy: 'not sent', timeout: 'not sent', not_owner: 'not sent', no_mod: 'not sent',
    needs_terminal: 'not sent', invalid: 'not sent', rejected: 'not sent',
    unknown: 'may have run', network: 'may have run',
  } satisfies Record<SendOutcome['kind'], string>
  const sample: Record<SendOutcome['kind'], SendOutcome> = {
    accepted: { kind: 'accepted' }, handed: ok, refused: { kind: 'refused', reason: 'busy', status: 429 }, no_instance: { kind: 'no_instance' },
    dropped: { kind: 'dropped', reason: 'x' }, busy: { kind: 'busy' }, timeout: { kind: 'timeout' }, not_owner: { kind: 'not_owner' }, no_mod: { kind: 'no_mod' },
    needs_terminal: { kind: 'needs_terminal' }, invalid: { kind: 'invalid', code: 'empty_text' }, rejected: { kind: 'rejected', status: 500, code: 'x' },
    unknown: { kind: 'unknown' }, network: { kind: 'network' },
  }
  it.each(Object.keys(classes) as SendOutcome['kind'][])('%s', async (kind) => {
    comments(2)
    bind()
    const p = start()
    await flush()
    calls[0].answer(sample[kind])
    if (classes[kind] === 'go on') {
      await flush()
      expect(calls).toHaveLength(2)
      expect(list()[0].sentAt).toBeTypeOf('number')
      calls[1].answer(ok)
      await p
      return
    }
    await p
    const [first, second] = list()
    expect(calls).toHaveLength(1)
    expect(second.sentAt).toBeUndefined()
    if (classes[kind] === 'may have run') expect(first.sentAt).toBeTypeOf('number')
    else expect(first.sentAt).toBeUndefined()
    const { result } = renderHook(() => useReviewSend(SID))
    expect(result.current.note?.outcome).toEqual(sample[kind])
  })

  it('a refusal is noted without the composer text it carried', async () => {
    comments(1)
    bind()
    const p = start()
    await flush()
    calls[0].answer({ kind: 'refused', reason: 'input_not_empty', status: 409, input: 'zq-synthetic-draft' })
    await p
    expect(renderHook(() => useReviewSend(SID)).result.current.note).toEqual({ outcome: { kind: 'refused', reason: 'input_not_empty', status: 409 } })
  })

  it('refused with text_left_in_terminal may have run', async () => {
    comments(1)
    bind()
    const p = start()
    await flush()
    calls[0].answer({ kind: 'refused', reason: 'text_left_in_terminal', status: 409 })
    await p
    expect(list()[0].sentAt).toBeTypeOf('number')
  })

  it('a throw is taken as network: it may have been sent', async () => {
    comments(1)
    bind()
    const p = start()
    await flush()
    calls[0].fail(new Error('boom'))
    await p
    expect(list()[0].sentAt).toBeTypeOf('number')
    expect(renderHook(() => useReviewSend(SID)).result.current.note?.outcome).toEqual({ kind: 'network' })
  })

  it('the second of three fails: the first stays sent, the third was never sent', async () => {
    const [a, b, c] = comments(3)
    bind()
    const p = start()
    await flush()
    calls[0].answer(ok)
    await flush()
    calls[1].answer({ kind: 'busy' })
    await p
    const byId = Object.fromEntries(list().map((x) => [x.id, x.sentAt]))
    expect(byId[a]).toBeTypeOf('number')
    expect(byId[b]).toBeUndefined()
    expect(byId[c]).toBeUndefined()
    expect(calls).toHaveLength(2)
  })
})

describe('changes while it is sending', () => {
  async function afterFirst(change: (ids: string[]) => void, keepsMark = false) {
    const ids = comments(3)
    bind()
    const p = start()
    await flush()
    change(ids)
    calls[0].answer(ok)
    await p
    expect(calls).toHaveLength(1) // the second message was never submitted
    if (!keepsMark) expect(list().find((c) => c.id === ids[1])?.sentAt).toBeUndefined()
    expect(list().find((c) => c.id === ids[2])?.sentAt).toBeUndefined()
  }
  it('a comment of the next message was edited', () => afterFirst((ids) => st().edit(SID, ids[1])))
  it('a comment of the next message was deleted', () => afterFirst((ids) => st().remove(SID, ids[1])))
  it('another window already sent a comment of the next message', () => afterFirst((ids) => {
    const m = JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_COMMENTS)!)
    m.state.byConversation[SID].comments.find((c: { id: string }) => c.id === ids[1]).sentAt = 9
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify(m))
  }, true))
  it('the pane shows another conversation now: the binding of this one is gone', () => afterFirst(() => forgetAdaptersWhere(() => true)))
  it('the tab was left and opened again (the same conversation bound anew): the rest still goes out', async () => {
    comments(2)
    bind()
    const p = start()
    await flush()
    bind()
    calls[0].answer(ok)
    await flush()
    expect(calls).toHaveLength(2)
    calls[1].answer(ok)
    await p
    expect(list().every((c) => typeof c.sentAt === 'number')).toBe(true)
  })
})

describe('two windows sending at once', () => {
  it('the check and the mark are one step under the cross-window lock: what the other window took is not sent again', async () => {
    const [a] = comments(1)
    bind()
    const locks = new FakeLockManager()
    vi.stubGlobal('navigator', navigatorWithLocks(locks))
    // the other window is inside the lock: it has checked, and marks before it leaves
    let leave!: () => void
    void locks.request(`purdex-review-send:${SID}`, {}, () => new Promise<void>((r) => { leave = r }))
    const p = start()
    await flush()
    expect(calls).toHaveLength(0)
    const m = JSON.parse(localStorage.getItem(STORAGE_KEYS.REVIEW_COMMENTS)!)
    m.state.byConversation[SID].comments[0].sentAt = 9
    localStorage.setItem(STORAGE_KEYS.REVIEW_COMMENTS, JSON.stringify(m))
    leave()
    await p
    expect(calls).toHaveLength(0)
    expect(sentAtInStorage(a)).toBe(9)
  })

  it('holds the cross-window lock until its message is answered: nothing of another window goes out in between', async () => {
    comments(1)
    bind()
    const locks = new FakeLockManager()
    vi.stubGlobal('navigator', navigatorWithLocks(locks))
    const p = start()
    await flush()
    expect(calls).toHaveLength(1)
    expect(locks.isHeld(`purdex-review-send:${SID}`)).toBe(true) // the message is out and not yet answered
    calls[0].answer(ok)
    await p
    expect(locks.isHeld(`purdex-review-send:${SID}`)).toBe(false)
  })

  it('a lock manager that fails: the comments stay unsent, and it says busy instead of throwing', async () => {
    comments(1)
    bind()
    vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: { request: () => Promise.reject(new Error('x')) } } }))
    await start()
    expect(calls).toHaveLength(0)
    expect(list()[0].sentAt).toBeUndefined()
    expect(renderHook(() => useReviewSend(SID)).result.current.note?.outcome).toEqual({ kind: 'busy' })
  })

  it('a lock never granted: nothing is sent, and it says busy', async () => {
    comments(1)
    bind()
    const locks = new FakeLockManager()
    vi.stubGlobal('navigator', navigatorWithLocks(locks))
    void locks.request(`purdex-review-send:${SID}`, {}, () => new Promise<void>(() => {}))
    vi.useFakeTimers()
    const p = start()
    await vi.advanceTimersByTimeAsync(5_000)
    await p
    vi.useRealTimers()
    expect(calls).toHaveLength(0)
    expect(list()[0].sentAt).toBeUndefined()
    expect(renderHook(() => useReviewSend(SID)).result.current.note?.outcome).toEqual({ kind: 'busy' })
  })
})

describe('outside the component', () => {
  it('the send goes on after the view that pressed it is gone, and its state is readable again', async () => {
    comments(2)
    bind()
    const view = renderHook(() => useReviewSend(SID))
    const p = start()
    await flush()
    expect(view.result.current.sending).toBe(true)
    view.unmount()
    calls[0].answer(ok)
    await flush()
    calls[1].answer(ok)
    await p
    expect(list().every((c) => typeof c.sentAt === 'number')).toBe(true)
    const again = renderHook(() => useReviewSend(SID))
    expect(again.result.current.sending).toBe(false)
  })

  it('counts as a write in flight for its pane, and tells listeners', async () => {
    comments(1)
    bind()
    let n = 0
    const off = subscribeReviewSend(() => { n++ })
    expect(reviewWritesInFlight(PANE)).toBe(0)
    const p = start()
    await flush()
    expect(reviewWritesInFlight(PANE)).toBe(1)
    expect(reviewWritesInFlight('other')).toBe(0)
    await act(async () => { calls[0].answer(ok); await p })
    expect(reviewWritesInFlight(PANE)).toBe(0)
    expect(n).toBeGreaterThanOrEqual(2)
    off()
  })

  it('the note is cleared when the next send starts', async () => {
    const [a] = comments(1)
    bind()
    let p = start()
    await flush()
    calls[0].answer({ kind: 'busy' })
    await p
    expect(renderHook(() => useReviewSend(SID)).result.current.note).toBeDefined()
    p = start()
    await flush()
    expect(renderHook(() => useReviewSend(SID)).result.current.note).toBeUndefined()
    calls[1].answer(ok)
    await p
    expect(a).toBeTruthy()
  })
})

describe('sendFeedback', () => {
  const feedback = (texts: string[]) => sendFeedback({ paneKey: PANE, hostId: HOST, sessionId: SID, texts })
  const note = () => renderHook(() => useReviewSend(SID)).result.current.note?.outcome
  const lockName = `purdex-review-send:${SID}`

  it('sends the messages one after the other, each for the same conversation, and leaves no note', async () => {
    bind()
    const p = feedback(['one', 'two'])
    await flush()
    expect(calls.map((c) => c.text)).toEqual(['one'])
    expect(calls[0].o).toEqual({ sameSession: true })
    calls[0].answer(ok)
    await flush()
    expect(calls.map((c) => c.text)).toEqual(['one', 'two'])
    calls[1].answer({ kind: 'accepted' })
    await p
    expect(note()).toBeUndefined()
  })

  it.each<[string, SendOutcome]>([
    ['may have run', { kind: 'network' }],
    ['refused', { kind: 'refused', reason: 'busy_streaming' } as SendOutcome],
    ['rejected', { kind: 'rejected', status: 409, code: 'owner_changed' }],
  ])('stops at a message that was %s: the rest is not sent, and the outcome is the note', async (_n, outcome) => {
    bind()
    const p = feedback(['one', 'two'])
    await flush()
    calls[0].answer(outcome)
    await p
    expect(calls).toHaveLength(1)
    expect(note()).toEqual(outcome)
  })

  it('a throw is taken as network', async () => {
    bind()
    const p = feedback(['one'])
    await flush()
    calls[0].fail(new Error('x'))
    await p
    expect(note()).toEqual({ kind: 'network' })
  })

  it('does nothing for a conversation with no adapter bound, and says so', async () => {
    await feedback(['one'])
    expect(note()).toEqual({ kind: 'rejected', status: 0, code: 'unbound' })
  })

  it('the pane shows another conversation by the second message: the rest stays unsent, and it says so', async () => {
    bind()
    const p = feedback(['one', 'two'])
    await flush()
    forgetAdaptersWhere(() => true)
    calls[0].answer(ok)
    expect(await p).toBe(1)
    expect(calls).toHaveLength(1)
    expect(note()).toEqual({ kind: 'rejected', status: 0, code: 'unbound' }) // a send that stopped half way is not taken for a whole one
  })

  it('answers how many messages were taken, so that what is left can be sent without the first ones again', async () => {
    bind()
    const whole = feedback(['one', 'two'])
    await flush()
    calls[0].answer(ok)
    await flush()
    calls[1].answer({ kind: 'accepted' } as SendOutcome)
    expect(await whole).toBe(2)
    const maybe = feedback(['one', 'two', 'three'])
    await flush()
    calls[2].answer(ok)
    await flush()
    calls[3].answer({ kind: 'network' })
    expect(await maybe).toBe(2) // the one that may have run is counted: like a comment that may have been sent, it is not sent again
    const refused = feedback(['one', 'two'])
    await flush()
    calls[4].answer(ok)
    await flush()
    calls[5].answer({ kind: 'refused', reason: 'busy_streaming' } as SendOutcome)
    expect(await refused).toBe(1) // surely not run: it is what is sent next
    expect(await feedback([])).toBe(0)
    forgetAdaptersWhere(() => true)
    expect(await feedback(['one'])).toBe(0)
  })

  it('nothing to send, or one already running: no second send', async () => {
    bind()
    await feedback([])
    expect(calls).toHaveLength(0)
    const p = feedback(['one'])
    await flush()
    void feedback(['again'])
    await flush()
    expect(calls.map((c) => c.text)).toEqual(['one'])
    calls[0].answer(ok)
    await p
  })

  it('holds the cross-window lock for the whole send: another window gets busy and sends nothing, and the lock is let go at the end', async () => {
    bind()
    const locks = new FakeLockManager()
    vi.stubGlobal('navigator', navigatorWithLocks(locks))
    const p = feedback(['one', 'two'])
    await flush()
    expect(locks.isHeld(lockName)).toBe(true)
    calls[0].answer(ok)
    await flush()
    expect(locks.isHeld(lockName)).toBe(true) // between the messages as well
    vi.useFakeTimers()
    const other = locks.request(lockName, {}, () => 'taken')
    calls[1].answer(ok)
    await vi.advanceTimersByTimeAsync(0)
    await p
    await expect(other).resolves.toBe('taken')
    expect(locks.isHeld(lockName)).toBe(false)
  })

  it('a lock manager that fails is said, not thrown: busy when nothing went out, "may have" when the send broke off', async () => {
    const failing = (request: unknown) => vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: { request } } }))
    bind()
    failing(() => Promise.reject(new Error('x')))
    expect(await feedback(['one'])).toBe(0)
    expect(calls).toHaveLength(0)
    expect(note()).toEqual({ kind: 'busy' })
    failing(async (_n: string, _o: unknown, body: () => Promise<void>) => { await body(); throw new Error('x') })
    const p = feedback(['one', 'two'])
    await flush()
    calls[0].answer(ok)
    await flush()
    calls[1].answer(ok)
    expect(await p).toBe(2)
    expect(note()).toEqual({ kind: 'unknown' })
    vi.unstubAllGlobals()
    const again = feedback(['one']) // and the conversation is free again
    await flush()
    calls[2].answer(ok)
    expect(await again).toBe(1)
  })

  it('a lock held by another window and never let go: nothing is sent, and it says busy', async () => {
    bind()
    const locks = new FakeLockManager()
    vi.stubGlobal('navigator', navigatorWithLocks(locks))
    void locks.request(lockName, {}, () => new Promise<void>(() => {}))
    vi.useFakeTimers()
    const p = feedback(['one'])
    await vi.advanceTimersByTimeAsync(5_000)
    await p
    vi.useRealTimers()
    expect(calls).toHaveLength(0)
    expect(note()).toEqual({ kind: 'busy' })
  })

  it('while it sends, the comments of the conversation are not sent, and it counts as a write in flight for its pane', async () => {
    comments(1)
    bind()
    const p = feedback(['one'])
    await flush()
    expect(reviewWritesInFlight(PANE)).toBe(1)
    expect(renderHook(() => useReviewSend(SID)).result.current.sending).toBe(true)
    await start()
    expect(calls.map((c) => c.text)).toEqual(['one'])
    calls[0].answer(ok)
    await p
    expect(reviewWritesInFlight(PANE)).toBe(0)
  })

  it('the note of the last send is cleared when the next starts', async () => {
    bind()
    let p = feedback(['one'])
    await flush()
    calls[0].answer({ kind: 'network' })
    await p
    expect(note()).toEqual({ kind: 'network' })
    p = feedback(['two'])
    await flush()
    expect(note()).toBeUndefined()
    calls[1].answer(ok)
    await p
  })
})
