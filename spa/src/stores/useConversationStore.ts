// spa/src/stores/useConversationStore.ts — the conversations this device follows (U3 plan D4). Keyed by
// `${hostId}\0${sessionId}`; each entry is the pure document of `lib/conversations/model` plus the connection's status.
//
// Ownership: a pane holds a conversation with `acquire` and lets go with the function it returns. The stream is ONE per
// conversation, ref-counted by its holders, and closed 30 s after the last one lets go (a tab switch unmounts the pane
// and mounts it again within that time without a reconnect); the entry is dropped with it.
//
// The loop for one conversation: a REST read first (the snapshot, or the increment from the held cursor — it is also what
// tells "the transcript is not there" apart from "the host is down", which a browser WebSocket cannot), then the stream
// from that cursor. A close, a `seq` gap or a failed read reconnects with backoff; every connect is a fresh ticket.
// Paging (`loadBefore` / `loadAfter`) and jumps (`jumpTo`) are one-at-a-time navigations: a jump aborts the earlier one (a page never aborts a jump), and the
// model's generation fence drops an answer that a snapshot or a jump has outdated.
import { create } from 'zustand'
import {
  ConversationApiError, fetchConversationSnapshot, fetchConversationSubagent, UNREADABLE_CODES,
  type SubagentAnswer,
} from '../lib/conversations/api'
import {
  applyAround, applyNewerPage, applyOlderPage,
  dropApprovals, emptyDoc, firstIndex, lastIndex, sameEpoch, staleStages, type ConversationDoc,
} from '../lib/conversations/model'
import { readConnect } from '../lib/conversations/connect-read'
import { applyFrame } from '../lib/conversations/apply-frame'
import { fetchNewerPage } from '../lib/conversations/newer-page'
import { openConversationSocket, type ConversationSocket } from '../lib/conversations/ws'
import type { Frame } from '../lib/conversations/types'

export type ConversationStatus = 'loading' | 'live' | 'reconnecting' | 'unreadable' | 'error'

export interface SubagentState {
  state: 'loading' | 'ready' | 'error'
  answer?: SubagentAnswer
}

export interface ConversationEntry {
  doc: ConversationDoc
  status: ConversationStatus
  /** Why it is unreadable (`not_found` | `provider_unsupported`), else ''. */
  reason: string
  /** An older page is being read. */
  paging: boolean
  /** A newer page of a history window is being read. */
  pagingNewer?: boolean
  subagents: Record<string, SubagentState>
}

/** Timings (ms); exported so tests can say what they wait for. */
export const CLOSE_AFTER_MS = 30_000
export const BACKOFF_START_MS = 1_000
export const BACKOFF_MAX_MS = 15_000
/** A transcript that is not there yet may appear (a session that has only just started): ask again this often. */
export const NOT_FOUND_RETRY_MS = 5_000
/** A read (snapshot or increment) that has not answered by then is given up on and retried with backoff. */
export const READ_TIMEOUT_MS = 15_000
export const PAGE_TURNS = 20
export const WINDOW_TURNS = 20

/** No first page has been read yet (no cursor): a read still loading, or timed out into `reconnecting`, is not an empty conversation. */
export const firstPagePending = ({ doc, status }: ConversationEntry): boolean =>
  doc.turns.length === 0 && !doc.cursor && (status === 'loading' || status === 'reconnecting')

export const conversationKey = (hostId: string, sessionId: string): string => `${hostId}\0${sessionId}`

interface Runtime {
  hostId: string
  sessionId: string
  refs: number
  closeTimer: ReturnType<typeof setTimeout> | null
  retryTimer: ReturnType<typeof setTimeout> | null
  socket: ConversationSocket | null
  /** Aborts the connect-time read. */
  connectAbort: AbortController | null
  /** The one navigation (page or jump) in flight. */
  nav: AbortController | null
  /** The navigation in flight when it is a page (a jump is cancelled by a later jump; a page is not). */
  page: AbortController | null
  /** The directions kept out by a navigation or a resume in flight, each with the turn it pages from: asked again when it ends, if the window still has that edge. */
  pageWanted: Map<'before' | 'after', number>
  /** Bumped by every jumpTo and returnToLive: the later navigation wins (#4273). */
  navId: number
  /** The returnToLive read that is out: a jump waits for it, so that its window lands after the newest one. */
  returning: Promise<void> | null
  backoff: number
  stopped: boolean
  /** Bumped by every connect attempt: a callback of an earlier attempt's socket is ignored. */
  attempt: number
}

interface ConversationState {
  byKey: Record<string, ConversationEntry>
  acquire: (hostId: string, sessionId: string) => () => void
  loadBefore: (hostId: string, sessionId: string) => Promise<void>
  /** The turns after a history window's last one; the page that reaches the newest turn resumes the stream (#4567). */
  loadAfter: (hostId: string, sessionId: string) => Promise<void>
  /** Resolves 'ok' when the window was applied; 'superseded' when a later navigation or a replacing snapshot came first; 'not_ready' while the
   *  newest window has not landed yet; else the API's error code (`item_not_found`, `item_not_shown`, …). */
  jumpTo: (hostId: string, sessionId: string, itemId: string) => Promise<string>
  /** The reader chose the end of the window it has: a jump still out answers 'superseded' (#4320). */
  cancelJump: (hostId: string, sessionId: string) => void
  /** Leaves a jump: the newest window again. True when THIS call ended on it and no navigation came after. */
  returnToLive: (hostId: string, sessionId: string) => Promise<boolean>
  loadSubagent: (hostId: string, sessionId: string, agentId: string) => Promise<void>
}

const runtimes = new Map<string, Runtime>()

const freshEntry = (): ConversationEntry => ({ doc: emptyDoc(), status: 'loading', reason: '', paging: false, subagents: {} })

export const useConversationStore = create<ConversationState>()((set, get) => {
  const patch = (key: string, f: (e: ConversationEntry) => Partial<ConversationEntry>) =>
    set((s) => {
      const cur = s.byKey[key]
      if (!cur) return s // closed meanwhile
      return { byKey: { ...s.byKey, [key]: { ...cur, ...f(cur) } } }
    })
  const patchDoc = (key: string, f: (d: ConversationDoc) => ConversationDoc) => patch(key, (e) => ({ doc: f(e.doc) }))

  const clearTimers = (rt: Runtime) => {
    if (rt.retryTimer) clearTimeout(rt.retryTimer)
    rt.retryTimer = null
  }

  const stop = (key: string) => {
    const rt = runtimes.get(key)
    if (!rt) return
    rt.stopped = true
    clearTimers(rt)
    if (rt.closeTimer) clearTimeout(rt.closeTimer)
    rt.socket?.close()
    rt.connectAbort?.abort()
    rt.nav?.abort()
    runtimes.delete(key)
    set((s) => {
      if (!(key in s.byKey)) return s
      const { [key]: _gone, ...rest } = s.byKey
      return { byKey: rest }
    })
  }

  const scheduleRetry = (key: string, rt: Runtime, delay: number) => {
    clearTimers(rt)
    rt.retryTimer = setTimeout(() => { rt.retryTimer = null; void connect(key, rt) }, delay)
  }

  const reconnectLater = (key: string, rt: Runtime, immediate = false) => {
    if (rt.stopped) return
    patch(key, (e) => (e.status === 'unreadable' ? {} : { status: 'reconnecting' }))
    const delay = immediate ? 0 : rt.backoff
    rt.backoff = Math.min(rt.backoff * 2, BACKOFF_MAX_MS)
    scheduleRetry(key, rt, delay)
  }

  const onFrame = (key: string, rt: Runtime, frame: Frame) => {
    if (rt.stopped) return
    const held = get().byKey[key]?.doc
    // A history window is not the stream's to replace: connect reads from the old cursor, is answered with the snapshot and keeps the window.
    if (frame.type === 'conversation.snapshot' && held?.detached && held.cursor) { void connect(key, rt); return }
    patchDoc(key, (d) => applyFrame(d, frame))
    rt.backoff = BACKOFF_START_MS
    patch(key, (e) => (e.status === 'live' ? {} : { status: 'live', reason: '' }))
  }

  /** Cancels the jump in flight (a page in flight is left alone: the window it extends stays), and asks for the page it kept out. */
  const cancelNavInFlight = (rt: Runtime) => {
    if (!rt.nav || rt.nav === rt.page) return
    rt.nav.abort()
    rt.nav = null
    askWanted(conversationKey(rt.hostId, rt.sessionId), rt) // the window stays, so the page asked meanwhile is still wanted
  }

  /** Each wanted direction is taken once; the one that finds the other in flight is noted again, and only a call from outside adds more. */
  const askWanted = (key: string, rt: Runtime) => {
    if (rt.nav || rt.returning || runtimes.get(key) !== rt) return
    const wanted = [...rt.pageWanted]
    rt.pageWanted.clear()
    const doc = get().byKey[key]?.doc
    if (!doc) return
    // Not by generation: a snapshot that keeps this edge moves no first / last turn, so the holder would never ask again.
    for (const [dir, edge] of wanted) if (edge === (dir === 'before' ? firstIndex : lastIndex)(doc)) void get()[dir === 'before' ? 'loadBefore' : 'loadAfter'](rt.hostId, rt.sessionId)
  }

  /**
   * The newest window again, through the connect path: not a second snapshot applied beside the stream (it could overwrite a frame
   * that arrived while it was out) but a read of the newest window and then the stream from its cursor, in that order. Jumps wait
   * for it (`rt.returning`).
   */
  const rereadNewest = (key: string, rt: Runtime) => {
    patchDoc(key, (d) => ({ ...d, cursor: '' }))
    return connectAsReturn(key, rt)
  }

  /** Connects at once from the held cursor, as what jumps and `returnToLive` wait for. */
  const connectAsReturn = async (key: string, rt: Runtime) => {
    clearTimers(rt)
    rt.backoff = BACKOFF_START_MS
    const run = connect(key, rt)
    rt.returning = run
    await run // never rejects: connect handles its own failures
    if (rt.returning !== run) return
    rt.returning = null
    // no stream: the read failed, and a page sent before the retry has caught up could be older than what the increment skips
    if (!rt.socket) rt.pageWanted.clear()
    askWanted(key, rt)
  }

  /** A page of another epoch (a daemon restart): connecting from the held cursor keeps a history window (#4589); else the newest window. */
  const rereadRewritten = (key: string, rt: Runtime) =>
    get().byKey[key]?.doc.detached && get().byKey[key]?.doc.cursor ? connectAsReturn(key, rt) : rereadNewest(key, rt)

  async function connect(key: string, rt: Runtime): Promise<void> {
    if (rt.stopped) return
    const attempt = ++rt.attempt
    rt.socket?.close()
    rt.socket = null
    rt.connectAbort?.abort()
    const ac = new AbortController()
    rt.connectAbort = ac
    patchDoc(key, staleStages)
    // A half-open connection never answers and never fails: without a deadline the loop would wait for it forever.
    let timedOut = false
    const arm = () => setTimeout(() => { timedOut = true; ac.abort() }, READ_TIMEOUT_MS)
    let deadline = arm()
    try {
      const gone = () => rt.stopped || attempt !== rt.attempt
      const rearm = () => { clearTimeout(deadline); deadline = arm() }
      const req = { doc: () => get().byKey[key]?.doc, patch: (f: (d: ConversationDoc) => ConversationDoc) => patchDoc(key, f), gone, signal: ac.signal, rearm, turns: WINDOW_TURNS }
      if (!(await readConnect(rt.hostId, rt.sessionId, req)) || gone()) return
    } catch (err) {
      if (rt.stopped || attempt !== rt.attempt) return
      if (ac.signal.aborted && !timedOut) return // superseded by the next attempt or by stop
      // the old socket was closed by hand (no onClose): its approvals are as unknown as after a dropped connection
      patchDoc(key, dropApprovals)
      if (err instanceof ConversationApiError && (UNREADABLE_CODES as readonly string[]).includes(err.code)) {
        patch(key, () => ({ status: 'unreadable', reason: err.code }))
        // a transcript that is not there may still appear; a provider this daemon does not read never will
        if (err.code === 'not_found') scheduleRetry(key, rt, NOT_FOUND_RETRY_MS)
        return
      }
      // a stale cursor the daemon cannot parse, or a host that is down or busy: start again with backoff
      if (err instanceof ConversationApiError && err.code === 'bad_cursor') patchDoc(key, (d) => ({ ...d, cursor: '' }))
      patch(key, () => ({ status: 'error' }))
      reconnectLater(key, rt)
      return
    } finally {
      clearTimeout(deadline)
    }
    const live = get().byKey[key]
    if (!live) return
    rt.socket = openConversationSocket({
      hostId: rt.hostId,
      sessionId: rt.sessionId,
      cursor: live.doc.cursor || undefined,
      turns: WINDOW_TURNS,
      onFrame: (f) => { if (attempt === rt.attempt) onFrame(key, rt, f) },
      onClose: (why) => {
        if (attempt !== rt.attempt || rt.stopped) return
        rt.socket = null
        // The approvals are the current connection's atomic set: with the connection gone they are unknown, and an
        // approval closed meanwhile (in the terminal, by another client) must not stay answerable. The next connection's
        // `approvals.snapshot` brings the real set back.
        patchDoc(key, dropApprovals)
        reconnectLater(key, rt, why.gap)
      },
    })
  }

  return {
    byKey: {},

    acquire: (hostId, sessionId) => {
      const key = conversationKey(hostId, sessionId)
      let rt = runtimes.get(key)
      if (!rt) {
        rt = {
          hostId, sessionId, refs: 0, closeTimer: null, retryTimer: null, socket: null, connectAbort: null, nav: null, page: null, pageWanted: new Map(), navId: 0, returning: null,
          backoff: BACKOFF_START_MS, stopped: false, attempt: 0,
        }
        runtimes.set(key, rt)
        set((s) => ({ byKey: { ...s.byKey, [key]: freshEntry() } }))
        void connect(key, rt)
      }
      if (rt.closeTimer) { clearTimeout(rt.closeTimer); rt.closeTimer = null }
      rt.refs += 1
      const mine = rt
      let released = false
      return () => {
        if (released) return
        released = true
        mine.refs -= 1
        if (mine.refs > 0 || mine.stopped) return
        mine.closeTimer = setTimeout(() => { if (mine.refs === 0 && runtimes.get(key) === mine) stop(key) }, CLOSE_AFTER_MS)
      }
    },

    loadBefore: async (hostId, sessionId) => {
      const key = conversationKey(hostId, sessionId)
      const rt = runtimes.get(key)
      const cur = get().byKey[key]
      if (!rt || !cur || cur.paging || !cur.doc.hasMoreBefore) return
      const before = firstIndex(cur.doc)
      if (before === null) return
      // paging is guarded above, so a navigation in flight here is a jump: the explicit one wins (it replaces the window anyway)
      // a resume in flight too: a page read before it has caught up could be older than what the increment skips
      if (rt.nav || rt.returning) { rt.pageWanted.set('before', before); return }
      const ac = new AbortController()
      rt.nav = ac
      rt.page = ac
      const generation = cur.doc.generation
      let rewritten = false
      patch(key, () => ({ paging: true }))
      const deadline = setTimeout(() => ac.abort(), READ_TIMEOUT_MS)
      try {
        const snap = await fetchConversationSnapshot(hostId, sessionId, { turns: PAGE_TURNS, before, signal: ac.signal })
        if (ac.signal.aborted) return
        const held = get().byKey[key]?.doc
        rewritten = held?.generation === generation && !sameEpoch(held, snap.cursor)
        patchDoc(key, (d) => applyOlderPage(d, snap, generation))
      } catch {
        /* the page stays unloaded; the holder asks again when the reader reaches the top again */
      } finally {
        clearTimeout(deadline)
        if (rt.nav === ac) rt.nav = null
        if (runtimes.get(key) === rt) patch(key, () => ({ paging: false })) // also when a jump aborted it: paging must not stay set
        if (rewritten && !rt.returning && runtimes.get(key) === rt) void rereadRewritten(key, rt)
        else askWanted(key, rt)
      }
    },

    loadAfter: async (hostId, sessionId) => {
      const key = conversationKey(hostId, sessionId)
      const rt = runtimes.get(key)
      const cur = get().byKey[key]
      if (!rt || !cur || cur.pagingNewer || !cur.doc.detached || rt.returning || cur.doc.cursor === '') return
      const last = lastIndex(cur.doc)
      if (last === null) return
      if (rt.nav) { rt.pageWanted.set('after', last); return }
      const ac = new AbortController()
      rt.nav = ac
      rt.page = ac
      const generation = cur.doc.generation
      let rewritten = false
      let joined = false
      const otherEpoch = (cursor: string) => {
        const held = get().byKey[key]?.doc
        return held?.generation === generation && !sameEpoch(held, cursor)
      }
      patch(key, () => ({ pagingNewer: true }))
      try {
        const snap = await fetchNewerPage(hostId, sessionId, { last, turns: PAGE_TURNS, timeoutMs: READ_TIMEOUT_MS, ac, stop: (s) => otherEpoch(s.cursor) })
        if (!snap || ac.signal.aborted) return // it can be aborted between the helper's return and this line
        rewritten = otherEpoch(snap.cursor)
        patchDoc(key, (d) => {
          const next = applyNewerPage(d, snap, generation)
          joined = next !== d && !next.detached
          return next
        })
      } catch {
        /* as for an older page: the holder asks again */
      } finally {
        if (rt.nav === ac) rt.nav = null
        if (runtimes.get(key) === rt) {
          patch(key, () => ({ pagingNewer: false }))
          // no await since the patch that joined: the old stream cannot move the cursor back to the present before this reads from it
          if (joined) void connectAsReturn(key, rt)
          else if (rewritten && !rt.returning) void rereadRewritten(key, rt)
        }
        askWanted(key, rt)
      }
    },

    jumpTo: async (hostId, sessionId, itemId) => {
      const key = conversationKey(hostId, sessionId)
      const rt = runtimes.get(key)
      if (!rt || !get().byKey[key]) return 'not_open'
      const id = ++rt.navId
      // Not by aborting that read: connect is also the reconnect loop, and its retry would put the newest window over the jump.
      if (rt.returning) {
        await rt.returning
        if (rt.navId !== id) return 'superseded'
      }
      // At most twice: once more when the re-read of the newest window (below) does not hold the item.
      for (let reread = false; ; reread = true) {
        const cur = get().byKey[key]
        if (runtimes.get(key) !== rt || !cur) return 'not_open'
        // Already in the window: nothing to read and the window stays. A jump still out is cancelled, as by any later one.
        if (cur.doc.turns.some((t) => t.items.some((i) => i.id === itemId))) {
          cancelNavInFlight(rt)
          return 'ok'
        }
        // The newest window has not landed (a failed read is being retried): the reconnect loop would put it over any jump.
        if (cur.doc.cursor === '') return 'not_ready'
        rt.nav?.abort()
        const ac = new AbortController()
        rt.nav = ac
        const generation = cur.doc.generation
        let outcome = 'superseded'
        let failed = false
        let outdated = false // another window took this one's place while it was read
        let timedOut = false // as in connect: a half-open read is a failure of its own, not a supersede
        const deadline = setTimeout(() => { timedOut = true; ac.abort() }, READ_TIMEOUT_MS)
        try {
          const snap = await fetchConversationSnapshot(hostId, sessionId, { turns: WINDOW_TURNS, around: itemId, signal: ac.signal })
          if (ac.signal.aborted) return outcome
          const held = get().byKey[key]?.doc
          // A window that reaches the newest turn is applied only when it stands where the stream does (the same cursor). Behind it, a
          // change already received would be lost and not sent twice (#4310); ahead of it, a late frame would set a turn back.
          // Either way the newest window is read again instead.
          const atEnd = snap.window.last_index >= snap.window.total_turns - 1
          if (!atEnd || held?.generation !== generation || held.cursor === '' || held.cursor === snap.cursor) {
            patchDoc(key, (d) => {
              if (d.cursor === '') { outcome = 'not_ready'; return d } // the newest window is being read again: it would land over this one
              const next = applyAround(d, snap, generation)
              if (next !== d) outcome = 'ok'
              else outdated = true
              return next
            })
            return outcome
          }
        } catch (err) {
          if (ac.signal.aborted && !timedOut) return outcome // a real fetch rejects with AbortError when the next navigation aborts it
          failed = true
          outcome = err instanceof ConversationApiError ? err.code || `http_${err.status}` : 'network'
          return outcome
        } finally {
          clearTimeout(deadline)
          if (rt.nav === ac) rt.nav = null
          // a newer jump holds `nav` again: the flag is left for its own end
          // a jump that failed on its own left the window as it was, and an outdated one left another that may keep the edge (`askWanted`
          // compares); a cancelled one, or one about to re-read the newest window, is being replaced
          if (failed || outdated) askWanted(key, rt)
          else if (rt.nav === null) rt.pageWanted.clear()
        }
        // the newest window has moved past the item twice over: given up, as for any window that was replaced meanwhile
        if (reread) return 'superseded'
        await rereadNewest(key, rt)
        if (rt.navId !== id) return 'superseded'
      }
    },

    // shortcut: a re-read a jump started cannot be cancelled (the stream is already closed): the newest window still replaces this one and older pages are dropped; upgrade when connect can be abandoned without losing the stream
    cancelJump: (hostId, sessionId) => {
      const rt = runtimes.get(conversationKey(hostId, sessionId))
      if (!rt) return
      rt.navId += 1 // a jump still waiting for returnToLive
      cancelNavInFlight(rt)
    },

    returnToLive: async (hostId, sessionId) => {
      const key = conversationKey(hostId, sessionId)
      const rt = runtimes.get(key)
      if (!rt || !get().byKey[key]) return false
      const id = ++rt.navId
      rt.nav?.abort()
      rt.nav = null
      rt.pageWanted.clear() // the window these were for is being left
      const held = get().byKey[key]?.doc
      // A newest read already out is this one too. Still detached with a cursor, what is out keeps that window (#4589): start over instead.
      await ((held?.detached && held.cursor ? null : rt.returning) ?? rereadNewest(key, rt))
      const doc = get().byKey[key]?.doc
      // A newest read empties the cursor, so there empty means it failed. A shared resume of a joined window keeps its cursor: true even
      // when that read failed (the window is the newest stretch already, the retry fills in the changes). No caller uses the value today.
      return runtimes.get(key) === rt && rt.navId === id && doc?.detached === false && doc.cursor !== ''
    },

    loadSubagent: async (hostId, sessionId, agentId) => {
      const key = conversationKey(hostId, sessionId)
      const cur = get().byKey[key]
      const rt = runtimes.get(key)
      if (!cur || !rt || cur.subagents[agentId]?.state === 'loading' || cur.subagents[agentId]?.state === 'ready') return
      // a request that outlives its conversation (closed after the last holder, then opened again) must not patch the new one
      const setSub = (st: SubagentState) => { if (runtimes.get(key) === rt) patch(key, (e) => ({ subagents: { ...e.subagents, [agentId]: st } })) }
      setSub({ state: 'loading' })
      try {
        const answer = await fetchConversationSubagent(hostId, sessionId, agentId)
        setSub({ state: 'ready', answer })
      } catch {
        setSub({ state: 'error' })
      }
    },
  }
})

/** The entry of one conversation, or undefined when nobody holds it. */
export const selectConversation = (hostId: string, sessionId: string) =>
  (s: Pick<ConversationState, 'byKey'>): ConversationEntry | undefined => s.byKey[conversationKey(hostId, sessionId)]

/** Tests: drop every conversation and its timers and sockets. */
export function resetConversationStore(): void {
  for (const key of [...runtimes.keys()]) {
    const rt = runtimes.get(key)!
    rt.stopped = true
    if (rt.retryTimer) clearTimeout(rt.retryTimer)
    if (rt.closeTimer) clearTimeout(rt.closeTimer)
    rt.socket?.close()
    rt.connectAbort?.abort()
    rt.nav?.abort()
  }
  runtimes.clear()
  useConversationStore.setState({ byKey: {} })
}
