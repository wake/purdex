// spa/src/lib/conversations/send.ts — sending (K-2): the daemon types a message through POST /api/sessions/{code}/submit; interrupt is still the session mod's (POST …/interrupt). What each answer means, and the destructive guard.
// The queue is in send-queue.ts.
//
// At most once: a submit carries a client_msg_id; a `refused` answer did not run anything (except `text_left_in_terminal`). `unknown`, a lost
// connection and `text_left_in_terminal` MAY have run: the caller never resends those by itself. The mod-route kinds (dropped / busy / timeout /
// no_mod / not_owner) are what the INTERRUPT route still answers; no submit produces them any more.
import { pinnedHostFetch } from '../host-api'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { isDestructive } from './send-plan'
import { refusalMessage, type Reset } from './send-refusal'

/** The daemon answers within 10 s (its own hand-out timeout); the client waits longer so it hears that answer. */
export const SUBMIT_TIMEOUT_MS = 30_000

export type SendOutcome =
  | { kind: 'accepted' }
  /** The daemon typed the message into the session (K-2): `fill` = the composer was filled and Enter pressed, `keys` = typed without a mod's confirmation. */
  | { kind: 'handed'; mode: 'fill' | 'keys' }
  /** The daemon understood the request and declined it (409 / 429): nothing was sent, except `text_left_in_terminal`. */
  /** `input`: the composer's text (`input_not_empty` / `input_has_attachment` only). Memory only: never stored or logged. */
  | { kind: 'refused'; reason: string; status: number; input?: string; inputTruncated?: boolean }
  /** Local: neither the pane nor the session list knows the tmux generation, so nothing is sent. */
  | { kind: 'no_instance' }
  | { kind: 'dropped'; reason: string }
  | { kind: 'busy' }
  | { kind: 'timeout' }
  | { kind: 'unknown'; reason?: string }
  | { kind: 'not_owner' }
  | { kind: 'no_mod' }
  | { kind: 'needs_terminal' }
  | { kind: 'invalid'; code: string }
  /** `typed`: from the terminal's route, whose codes are not words for a person; a worker's are shown. */
  /** `unsent`: the message request never went out. */
  | { kind: 'rejected'; status: number; code: string; typed?: true; unsent?: true }
  | { kind: 'network' }

/** The request may have run (or still run): never resent automatically, settled from the transcript. */
export const mayHaveRun = (o: SendOutcome): boolean =>
  o.kind === 'unknown' || o.kind === 'network' || (o.kind === 'refused' && o.reason === 'text_left_in_terminal')

export interface SendPort {
  /** `sameSession`: the daemon refuses (owner_changed, nothing typed) when the pane shows another conversation than this port's. */
  submit(text: string, clientMsgId: string, o?: { sameSession?: true; reset?: Reset }): Promise<SendOutcome>
  interrupt(): Promise<SendOutcome>
  /** A port fixed on where `submit` would go now, for a request that has to wait first. A port that has it is the only one the queue delays. */
  pin?(): SendPort
  /** The same `client_msg_id` sent again gets the first answer's turn back: the other side never takes the message twice. */
  replays?: true
  /**
   * How the transcript echoes a message this port handed over, when it is not the terminal's (a row stamped within seconds of the hand-out, source
   * `user`): the sources that count as the echo, and how long after the answer a row may still be taken for it. A worker's message may wait in
   * Nexen's own queue for a whole turn, so its row comes late and may be `queued`.
   */
  echo?: { sources: readonly string[]; afterMs: number }
}

/** Where a typed submit goes: the tmux session code (not the conversation id) and the generation the pane believes in. */
export interface SubmitTarget { code: string; instance: string }

const path = (sessionId: string, verb: 'interrupt') => `/api/conversations/claude/${encodeURIComponent(sessionId)}/${verb}`

async function post(hostId: string, p: string, body: unknown): Promise<SendOutcome> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), SUBMIT_TIMEOUT_MS)
  try {
    const res = await pinnedHostFetch(hostId, p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal })
    let json: { status?: string; reason?: string; error?: string } | null = null
    try { json = await res.json() } catch { /* no JSON body: the status alone */ }
    if (res.ok) return fromStatus(json?.status, json?.reason)
    const code = typeof json?.error === 'string' ? json.error : ''
    if (res.status === 409 && code === 'no_mod') return { kind: 'no_mod' }
    if (res.status === 409 && code === 'not_owner') return { kind: 'not_owner' }
    if (res.status === 400 && code === 'needs_terminal') return { kind: 'needs_terminal' }
    if (res.status === 400 && (code === 'empty_text' || code === 'too_long' || code === 'bad_text')) return { kind: 'invalid', code }
    // an answer from the daemon (400 / 404 / 429 / 503 …): refused before anything was handed to a mod
    return { kind: 'rejected', status: res.status, code }
  } catch {
    return { kind: 'network' } // the request may have reached the daemon: unknown to us
  } finally {
    clearTimeout(timer)
  }
}

function fromStatus(status?: string, reason?: string): SendOutcome {
  switch (status) {
    case 'accepted': return { kind: 'accepted' }
    case 'dropped': return { kind: 'dropped', reason: reason ?? '' }
    case 'busy': return { kind: 'busy' }
    case 'timeout': return { kind: 'timeout' }
    case 'no_mod': return { kind: 'no_mod' }
    default: return reason === 'not_owner' ? { kind: 'not_owner' } : { kind: 'unknown', reason }
  }
}

/**
 * POST /api/sessions/{code}/submit (K-2): the daemon types the message. One answer shape `{outcome?, mode?, reason?, error?}`:
 * 200 handed / unknown; 409 / 429 `outcome: refused` (nothing sent, except text_left_in_terminal); 400 / 403 / 404, and a 500 / 503 that names a
 * code, did not run. 502 / 504 (a proxy's), a 5xx with no code and any other 409 may have run: unknown.
 */
export async function submitTyped(hostId: string, target: SubmitTarget, text: string, clientMsgId: string, expectedSession?: string, reset?: Reset): Promise<SendOutcome> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), SUBMIT_TIMEOUT_MS)
  try {
    const res = await pinnedHostFetch(hostId, `/api/sessions/${encodeURIComponent(target.code)}/${reset ? 'submit-reset' : 'submit'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
      body: JSON.stringify({ text, client_msg_id: clientMsgId, expected_tmux_instance: target.instance, ...(expectedSession ? { expected_session_id: expectedSession } : {}), ...(reset?.expectedInput !== undefined ? { expected_input: reset.expectedInput } : {}) }),
    })
    let json: { outcome?: string; mode?: string; reason?: string; error?: string; input?: string; input_truncated?: boolean } | null = null
    try { json = await res.json() } catch { /* no JSON body: the status alone */ }
    const code = typeof json?.error === 'string' && json.error ? json.error : typeof json?.reason === 'string' ? json.reason : ''
    if (res.status === 502 || res.status === 504) return { kind: 'unknown' }
    if (res.ok) {
      if (json?.outcome === 'handed') return { kind: 'handed', mode: json.mode === 'keys' ? 'keys' : 'fill' }
      return { kind: 'unknown', ...(json?.reason ? { reason: json.reason } : {}) } // unknown, or an answer we cannot read: it may have run
    }
    if ((res.status === 409 || res.status === 429) && json?.outcome === 'refused') {
      return { kind: 'refused', reason: code, status: res.status, ...(typeof json.input === 'string' ? { input: json.input } : {}), ...(json.input_truncated ? { inputTruncated: true } : {}) }
    }
    if (res.status === 409 || (res.status >= 500 && !code)) return { kind: 'unknown' } // a 409 may be text_left_in_terminal
    if (res.status === 400 && code === 'needs_terminal') return { kind: 'needs_terminal' }
    if (res.status === 400 && (code === 'empty_text' || code === 'too_long' || code === 'bad_text')) return { kind: 'invalid', code }
    // Go's mux answers an unknown route 404 in plain text: a daemon older than the submit route. Ours always carries error / reason.
    if (res.status === 404 && !code) return { kind: 'rejected', status: 404, code: 'daemon_outdated' }
    return { kind: 'rejected', status: res.status, code } // not run
  } catch {
    return { kind: 'network' } // the request may have reached the daemon: unknown to us
  } finally {
    clearTimeout(timer)
  }
}

/** One row a recall took (`at` = its header row's, `text` = its text without trailing whitespace), with its client_msg_id when the daemon's ledger knows it. */
export interface RecalledRow { at: number; text: string; client_msg_id?: string }

/** How a take-back ended (K-2b, mirrors typed_recall.go): the text came back, nothing was popped, or Up may have been pressed without the text reaching us. */
export type RecallOutcome =
  /** `recalled`: the queue rows that came back, named by the daemon; absent from a daemon that does not say. */
  | { kind: 'back'; text: string; recalled?: RecalledRow[] }
  /** The daemon declined or could not start (400 / 404 / 409 / 429 / 500 / 503): nothing was popped from Claude Code's queue. */
  | { kind: 'not_run'; reason: string; status: number }
  /** `200 unknown`, `503 keys_failed`, or no answer: Up may have popped the queue; the text may be in the terminal's input. Not retried by hand. */
  | { kind: 'may_have_popped'; reason: string }

/**
 * POST /api/sessions/{code}/recall (K-2b): `clientMsgId` is the user action's id; a lost connection is retried ONCE with the same id (the daemon
 * records every answer after Up under it and replays it, so a retry never presses Up twice), then the take-back `may_have_popped`.
 * `sessionId` is named unless the daemon is known not to find that conversation (`namesOwner`); the body is built once, so the retry sends the same one.
 */
export async function recallTyped(hostId: string, target: SubmitTarget, clientMsgId: string, sessionId?: string): Promise<RecallOutcome> {
  const body = JSON.stringify({ client_msg_id: clientMsgId, expected_tmux_instance: target.instance, ...(sessionId && namesOwner(hostId) ? { expected_session_id: sessionId } : {}) })
  const attempt = async (): Promise<RecallOutcome | null> => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), SUBMIT_TIMEOUT_MS)
    try {
      const res = await pinnedHostFetch(hostId, `/api/sessions/${encodeURIComponent(target.code)}/recall`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
        body,
      })
      let json: { outcome?: string; reason?: string; error?: string; text?: string; recalled?: RecalledRow[] } | null = null
      try { json = await res.json() } catch { /* no JSON body: the status alone */ }
      const code = typeof json?.error === 'string' && json.error ? json.error : typeof json?.reason === 'string' ? json.reason : ''
      if (res.ok) {
        if (typeof json?.text === 'string' && json.text !== '') {
          const named = Array.isArray(json.recalled) && json.recalled.every((r) => typeof r?.at === 'number' && typeof r.text === 'string')
          return { kind: 'back', text: json.text, ...(named ? { recalled: json.recalled } : {}) }
        }
        return { kind: 'may_have_popped', reason: json?.outcome === 'unknown' && json.reason ? json.reason : 'unreadable' }
      }
      if (res.status === 503 && code === 'keys_failed') return { kind: 'may_have_popped', reason: 'keys_failed' }
      if (res.status === 404 && !code) return { kind: 'not_run', reason: 'daemon_outdated', status: 404 } // Go's mux: a daemon with no /recall
      return { kind: 'not_run', reason: code, status: res.status }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  return (await attempt()) ?? (await attempt()) ?? { kind: 'may_have_popped', reason: 'network' }
}

/** The terminal's take-back: one NEW id per call (per user action); no target sends nothing. */
export const typedRecall = (hostId: string, sessionId: string, target: () => SubmitTarget | null) => async (): Promise<RecallOutcome> => {
  const t = target()
  if (!t || !t.code || !t.instance) return { kind: 'not_run', reason: 'no_instance', status: 0 }
  return recallTyped(hostId, t, newClientMsgId(), sessionId)
}

/** How a send-now ended (mirrors the daemon's /send-now, plan §1.3): Claude Code's queue went out now, nothing was sent, or it may have. */
export type SendNowOutcome =
  | { kind: 'sent_now' }
  /** The daemon declined (409 / 429, or no route): no keys were sent. */
  | { kind: 'refused'; reason: string }
  /** `200 unknown`, or no answer: the keys may have been pressed. Not retried by hand. */
  | { kind: 'unknown'; reason: string }

/** POST /api/sessions/{code}/send-now: `clientMsgId` is the user action's id (the daemon records the answer under it and replays it). */
export async function sendNowTyped(hostId: string, target: SubmitTarget, clientMsgId: string, expectedSession?: string): Promise<SendNowOutcome> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), SUBMIT_TIMEOUT_MS)
  try {
    const res = await pinnedHostFetch(hostId, `/api/sessions/${encodeURIComponent(target.code)}/send-now`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
      body: JSON.stringify({ client_msg_id: clientMsgId, expected_tmux_instance: target.instance, ...(expectedSession ? { expected_session_id: expectedSession } : {}) }),
    })
    let json: { outcome?: string; reason?: string; error?: string } | null = null
    try { json = await res.json() } catch { /* no JSON body: the status alone */ }
    const code = typeof json?.error === 'string' && json.error ? json.error : typeof json?.reason === 'string' ? json.reason : ''
    if (res.ok) {
      if (json?.outcome === 'sent_now') return { kind: 'sent_now' }
      return { kind: 'unknown', reason: json?.outcome === 'unknown' && json.reason ? json.reason : 'unreadable' }
    }
    if (res.status === 404 && !code) return { kind: 'refused', reason: 'daemon_outdated' } // Go's mux: a daemon with no /send-now
    // Only what the contract says ran nothing is a refusal: 409 / 429, and 400 / 404 that name a reason. Anything else (a 5xx, a proxy's 408, an
    // unlisted status) may have come after the keys went out.
    if (res.status === 409 || res.status === 429 || ((res.status === 400 || res.status === 404) && code !== '')) return { kind: 'refused', reason: code }
    return { kind: 'unknown', reason: code || `http_${res.status}` }
  } catch {
    return { kind: 'unknown', reason: 'network' } // the request may have reached the daemon
  } finally {
    clearTimeout(timer)
  }
}

/** The terminal's send-now: one NEW id per call (per user action); no target sends nothing. */
export const typedSendNow = (hostId: string, sessionId: string, target: () => SubmitTarget | null) => async (): Promise<SendNowOutcome> => {
  const t = target()
  if (!t || !t.code || !t.instance) return { kind: 'refused', reason: 'no_instance' }
  return sendNowTyped(hostId, t, newClientMsgId(), sessionId)
}

const SEND_NOW_REASONS = new Set(['nothing_queued', 'no_owner', 'owner_changed', 'no_instance', 'daemon_outdated', 'offline'])
/** These mean what they mean for a send: the same words (send-refusal.ts). */
const SEND_NOW_AS_SEND = new Set(['input_not_empty', 'waiting', 'dialog_open', 'pane_busy', 'generation', 'busy'])

/** The message for a send-now (i18n keys under deck.sendnow). `sent_now` says the reply in progress may be interrupted: that is what the keys do. */
export function sendNowMessage(o: SendNowOutcome): OutcomeMessage {
  if (o.kind === 'sent_now') return { key: 'deck.sendnow.done', tone: 'ok' }
  if (o.kind === 'unknown') return { key: 'deck.sendnow.unknown', tone: 'warn' }
  if (SEND_NOW_AS_SEND.has(o.reason)) return refusalMessage(o.reason)
  if (SEND_NOW_REASONS.has(o.reason)) return { key: `deck.sendnow.refused.${o.reason}`, tone: 'error' }
  return { key: 'deck.sendnow.refused.other', params: { code: o.reason || '-' }, tone: 'error' }
}

const RECALL_REASONS = new Set(['input_not_empty', 'recall_mismatch', 'nothing_queued', 'recall_unsupported', 'recall_too_long', 'input_not_cleared', 'busy', 'owner_changed'])

/** The message for a take-back that did not bring the text back (i18n keys under deck.recall). */
export function recallMessage(o: Exclude<RecallOutcome, { kind: 'back' }>): OutcomeMessage {
  if (o.kind === 'may_have_popped') return { key: 'deck.recall.may_have_popped', tone: 'warn' }
  if (RECALL_REASONS.has(o.reason)) return { key: `deck.recall.${o.reason}`, tone: o.reason === 'busy' ? 'warn' : 'error' }
  return { key: 'deck.recall.other', params: { code: o.reason || String(o.status) }, tone: 'error' }
}

export function interruptSession(hostId: string, sessionId: string): Promise<SendOutcome> {
  return post(hostId, path(sessionId, 'interrupt'), {})
}

/**
 * The port of a queue made before its pane bound an adapter (a fallback `make`): it can interrupt, and it can NOT submit — the old mod
 * submit route is gone for a terminal pane, and a typed submit needs the pane's target, which only the bound adapter has.
 */
export const unboundSendPort = (hostId: string, sessionId: string): SendPort => ({
  submit: async () => ({ kind: 'rejected', status: 0, code: 'unbound', typed: true }),
  interrupt: () => interruptSession(hostId, sessionId),
})

/**
 * Whether a submit or a take-back names the conversation, read at the moment of the request. An UNKNOWN capability (not read yet, or a failed
 * `/api/info`) names it too: at worst an old daemon refuses a named send, while an unnamed one can go into another conversation.
 */
// COMPAT(named-owner) revisit:2027-04-30 所有在用的 daemon 都宣告 sessions.named_owner.v1 之後，拿掉判斷、一律指名
const namesOwner = (hostId: string): boolean => useNexHostStore.getState().byHost[hostId]?.daemonCapabilities?.includes('sessions.named_owner.v1') !== false

/**
 * The terminal's port (K-2): submit types through the daemon, `target()` is read at each call so a generation stamped later is the one sent;
 * no target sends nothing. Interrupt stays on the mod route.
 */
export const typedSendPort = (hostId: string, sessionId: string, target: () => SubmitTarget | null): SendPort => ({
  submit: async (text, id, o) => {
    const t = target()
    if (!t || !t.code || !t.instance) return { kind: 'no_instance' }
    const out = await submitTyped(hostId, t, text, id, o?.sameSession || o?.reset || namesOwner(hostId) ? sessionId : undefined, o?.reset)
    return out.kind === 'rejected' ? { ...out, typed: true } : out
  },
  interrupt: () => interruptSession(hostId, sessionId),
  pin: () => {
    const t = target()
    return typedSendPort(hostId, sessionId, () => t)
  },
})

export const newClientMsgId = (): string => crypto.randomUUID()

export interface OutcomeMessage {
  /** An i18n key under deck.send. */
  key: string
  params?: Record<string, string | number>
  tone: 'ok' | 'warn' | 'error'
}

/** The refusal codes a worker (Nexen) answers that have their own words (`execution.error.*`); any other code is shown as it is. */
const WORKER_REFUSALS = new Set(['invalid_text', 'execution_archived', 'execution_terminal', 'turn_failed_to_launch', 'turn_stalled', 'interrupt_unconfirmed'])

/** The message for an outcome (i18n keys; zh-TW and en in the locale files). */
export function outcomeMessage(o: SendOutcome): OutcomeMessage {
  if (o.kind === 'rejected' && o.code === 'pane_closed') return { key: 'deck.send.pane_closed', tone: 'warn' }
  if (o.kind === 'rejected' && WORKER_REFUSALS.has(o.code)) return { key: `execution.error.${o.code}`, tone: 'error' }
  if (o.kind === 'rejected' && o.code === 'daemon_outdated') return { key: 'deck.send.daemon_outdated', tone: 'error' }
  if (o.kind === 'rejected' && o.typed) return { key: 'deck.send.refused_other', tone: 'error' }
  switch (o.kind) {
    case 'accepted': return { key: 'deck.send.accepted', tone: 'ok' }
    case 'handed': return { key: o.mode === 'keys' ? 'deck.send.handed_keys' : 'deck.send.handed', tone: 'ok' }
    case 'refused': return refusalMessage(o.reason) // without the composer text: only the bubble shows it
    case 'no_instance': return { key: 'deck.send.no_instance', tone: 'error' }
    case 'dropped': return refusalMessage(o.reason === 'session_changed' ? 'owner_changed' : o.reason) // the mod's name for the same thing
    case 'busy': return { key: 'deck.send.busy', tone: 'warn' }
    case 'timeout': return { key: 'deck.send.timeout', tone: 'error' }
    case 'unknown': return { key: 'deck.send.unknown', tone: 'warn' }
    case 'not_owner': return { key: 'deck.send.not_owner', tone: 'warn' }
    case 'no_mod': return { key: 'deck.send.no_mod', tone: 'error' }
    case 'needs_terminal': return { key: 'deck.send.needs_terminal', tone: 'warn' }
    case 'invalid': return { key: o.code === 'too_long' ? 'deck.send.too_long' : 'deck.send.empty', tone: 'error' }
    case 'rejected': return { key: 'deck.send.rejected', params: { code: o.code || String(o.status) }, tone: 'error' }
    case 'network': return { key: 'deck.send.network', tone: 'warn' }
  }
}

/** An interrupt whose answer does not say whether the turn stopped. */
const INTERRUPT_UNSURE = new Set<SendOutcome['kind']>(['unknown', 'network', 'not_owner', 'timeout', 'busy'])

/** outcomeMessage's words that speak of a message, and what Stop says instead. */
const INTERRUPT_WORDS: Record<string, Pick<OutcomeMessage, 'key' | 'tone'>> = {
  'deck.send.rejected': { key: 'deck.send.interrupt_rejected', tone: 'error' },
  'deck.send.no_mod': { key: 'deck.send.refused.interrupt_failed', tone: 'warn' },
  'deck.send.refused_other': { key: 'deck.send.refused.interrupt_failed', tone: 'warn' },
  'deck.send.refused.owner_changed': { key: 'deck.send.refused.interrupt_failed', tone: 'warn' },
}

/** Stop's words: outcomeMessage's, except where those speak of a message being sent. */
export function interruptMessage(o: SendOutcome): OutcomeMessage {
  if (o.kind === 'accepted') return { key: 'deck.send.interrupt_sent', tone: 'ok' }
  // engine_timeout: the gateway gave up waiting, the interrupt may have reached the worker
  if (INTERRUPT_UNSURE.has(o.kind) || (o.kind === 'rejected' && o.code === 'engine_timeout')) return { key: 'deck.send.interrupt_unsure', tone: 'warn' }
  const m = outcomeMessage(o)
  return { ...m, ...INTERRUPT_WORDS[m.key] }
}

/** The second-press guard: a destructive-looking draft is sent only when the same text is submitted again within `windowMs`. */
export const DESTRUCTIVE_WINDOW_MS = 5000

export class DestructiveGuard {
  private pending: { text: string; at: number } | null = null
  private readonly now: () => number
  private readonly windowMs: number

  constructor(now: () => number = Date.now, windowMs = DESTRUCTIVE_WINDOW_MS) {
    this.now = now
    this.windowMs = windowMs
  }

  /** 'confirm': ask 「真的要送出？」 and wait for a second press; 'send': go ahead. */
  check(text: string): 'send' | 'confirm' {
    if (!isDestructive(text)) { this.pending = null; return 'send' }
    const p = this.pending
    if (p && p.text === text && this.now() - p.at <= this.windowMs) { this.pending = null; return 'send' }
    this.pending = { text, at: this.now() }
    return 'confirm'
  }

  reset(): void { this.pending = null }
}
