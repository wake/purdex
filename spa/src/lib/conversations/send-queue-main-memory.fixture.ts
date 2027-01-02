// Shared by the send-queue tests of #4554: the main process's store as an in-memory fake (spec 2027-01-02-unresolved-sends §5), a port, and stages.
import { vi } from 'vitest'
import { sendQueueFor } from './send-queue'
import type { LostEvidence } from './send-queue-lost'
import type { SendOutcome, SendPort } from './send'
import type { Stage, UserItem } from './types'

/** One window. A part is `gone` unless its page is listed in `live` (another window that is still open). */
export function fakeMain() {
  const data = new Map<string, Map<string, HeldSends>>()
  const live = new Set<string>()
  const partsOf = (conversation: string) => data.get(conversation) ?? data.set(conversation, new Map()).get(conversation)!
  const takeNow = (page: string, conversation: string): HeldPart[] =>
    [...partsOf(conversation)].filter(([p]) => p !== page).map(([p, held]) => structuredClone({ page: p, gone: !live.has(p), held }))
  const putNow = (page: string, conversation: string, held: HeldSends, adopted: string[]): boolean => {
    const parts = partsOf(conversation)
    for (const p of adopted) if (!live.has(p)) parts.delete(p)
    parts.delete(page)
    if (held.entries.length > 0) parts.set(page, structuredClone(held))
    return true
  }
  const take = vi.fn(async (page: string, conversation: string): Promise<HeldPart[] | null> => takeNow(page, conversation))
  const put = vi.fn(async (page: string, conversation: string, held: HeldSends, adopted: string[]): Promise<boolean> => putNow(page, conversation, held, adopted))
  return {
    data, live, take, put, takeNow, putNow,
    install: () => { window.electronAPI = { takeUnresolvedSends: take, putUnresolvedSends: put } as unknown as Window['electronAPI'] },
    uninstall: () => { delete (window as { electronAPI?: unknown }).electronAPI },
    /** Every message stored for the conversation, of all pages. */
    held: (conversation = '|h|s') => [...(data.get(conversation)?.values() ?? [])].flatMap((h) => h.entries),
  }
}

/** `pinned`: a port that can pin its target, as the terminal's does; only such a port waits for the write. */
export function fakePort(pinned = true) {
  const calls: Array<{ text: string; id: string; resolve: (o: SendOutcome) => void }> = []
  const port: SendPort = {
    submit: vi.fn((text: string, id: string) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) })),
    interrupt: vi.fn(() => Promise.resolve<SendOutcome>({ kind: 'accepted' })),
  }
  if (pinned) port.pin = () => port
  return { calls, port }
}

export function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

/** A pane's queue of the conversation `|h|s`, in stages mode, with what its screen would report. */
export function openPage(o: { pinned?: boolean; key?: string; port?: SendPort } = {}) {
  const { calls, port } = fakePort(o.pinned ?? true)
  const used = o.port ?? port
  const q = sendQueueFor(o.key ?? 'p1|h|s', () => used)
  q.setStagesMode(true)
  const see = (stages: Record<string, Stage>, over: Partial<LostEvidence> = {}) => {
    q.setStages(stages)
    q.setEvidence({ items: [], shownRows: [], rawRows: [], queueCut: false, stages, live: true, linked: true, coveredFrom: -Infinity, scope: '|h|s', ...over })
  }
  return { q, calls, port: used, see }
}

/** A stored message of an earlier page, Enter pressed at `enteredAt` and the daemon's word since unknown to this page. */
export const heldEntry = (id: string, over: Partial<HeldEntry> = {}, enteredAt = 1_001_000): HeldEntry => ({
  id, ids: [id], text: 'hi', state: 'sent', createdAt: enteredAt, undoUntil: enteredAt, startedAt: enteredAt, handedAt: enteredAt, mode: 'fill',
  stage: { stage: 'queued', at: enteredAt, entered_at: enteredAt }, ...over,
})
export const held = (entries: HeldEntry[], owned: string[] = [], spent: HeldSends['spent'] = []): HeldSends => ({ entries, owned, spent })

export const st = (client_msg_id: string, stage: string, over: Partial<Stage> = {}): Stage => ({ client_msg_id, stage, at: 1_003_000, ...over })
export const byId = (...list: Stage[]): Record<string, Stage> => Object.fromEntries(list.map((s) => [s.client_msg_id, s]))
export const user = (id: string, text: string, at: number): UserItem => ({ id, type: 'user', text, at, index: 0, source: 'user' })
