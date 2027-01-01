// Shared by the send-queue tests of #4554: the main process's store as an in-memory fake (spec 2027-01-02-unresolved-sends §5), a port, and stages.
import { vi } from 'vitest'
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

export function fakePort() {
  const calls: Array<{ text: string; id: string; resolve: (o: SendOutcome) => void }> = []
  const port: SendPort = {
    submit: vi.fn((text: string, id: string) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) })),
    interrupt: vi.fn(() => Promise.resolve<SendOutcome>({ kind: 'accepted' })),
  }
  return { calls, port }
}

export const st = (client_msg_id: string, stage: string, over: Partial<Stage> = {}): Stage => ({ client_msg_id, stage, at: 1_003_000, ...over })
export const byId = (...list: Stage[]): Record<string, Stage> => Object.fromEntries(list.map((s) => [s.client_msg_id, s]))
export const user = (id: string, text: string, at: number): UserItem => ({ id, type: 'user', text, at, index: 0, source: 'user' })
