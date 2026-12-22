// Unsaved-editor drafts in IndexedDB, one per (window, buffer key); see
// docs/specs/2026-12-21-editor-stop-bleeding-spec.md §5.3. A window takes over a draft only when its owner is gone.
import type { EditorEncoding } from '../stores/useEditorStore'
import type { FileMeta } from './fs-backend'
import { openIDB } from './storage/idb'

export interface EditorDraft {
  key: string
  content: string
  /** The on-disk text the draft was made from. */
  savedContent: string
  encoding: EditorEncoding
  lastStat: FileMeta | null
  at: number
}

export interface DraftBox {
  put(draft: Omit<EditorDraft, 'at'>): Promise<void>
  remove(key: string): Promise<void>
  /** `accept` is asked, inside the claim, whether the caller takes the draft found; one it declines stays exactly as it was, unclaimed. */
  take(key: string, accept?: (draft: EditorDraft) => boolean): Promise<EditorDraft | undefined>
  /** The draft leaves with a tab moved to another window: written as nobody's, so the window that opens the file takes it. This window's own copy goes. */
  handOver(draft: Omit<EditorDraft, 'at'>): Promise<void>
  close(): void
}

const DB_NAME = 'pdx-editor-drafts'
const CHANNEL = 'pdx-editor-drafts'
const LOCK_PREFIX = 'pdx-editor-drafts:'
const REPLY_WAIT_MS = 250

type Row = EditorDraft & { owner: string }
type Msg = { ask: string[] } | { alive: string }

const openDrafts = () => openIDB(DB_NAME, 1, (db) => {
  db.createObjectStore('drafts', { keyPath: ['owner', 'key'] }).createIndex('key', 'key')
})

export function openDraftBox(windowId: string): DraftBox {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  let release: () => void = () => {}
  let closed = false // close() may come before the lock does: it is then let go as it arrives, or others would take this window for alive
  let channel: BroadcastChannel | undefined
  const listeners = new Set<(id: string) => void>()
  let ready: Promise<void>

  if (locks?.request) {
    // Held until close(); `ready` resolves once we hold it, i.e. once others can see we are here.
    // No lock to be had: `ready` rejects, so this window writes and claims nothing. Written without the lock, its drafts would look ownerless to everyone.
    ready = new Promise<void>((granted, refused) => {
      locks.request(LOCK_PREFIX + windowId, { mode: 'exclusive' }, () => new Promise<void>((done) => { release = done; granted(); if (closed) done() })).catch(refused)
    })
    ready.catch(() => {})
  } else {
    ready = Promise.resolve()
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL)
      channel.onmessage = (e: MessageEvent<Msg>) => {
        const m = e.data
        if ('ask' in m) { if (m.ask.includes(windowId)) channel?.postMessage({ alive: windowId } satisfies Msg) }
        else listeners.forEach((l) => l(m.alive))
      }
    }
  }

  /** Which of `ids` still have a live window. Anything unknowable counts as gone only if we could ask and nobody answered. */
  async function aliveOf(ids: string[]): Promise<Set<string>> {
    if (locks?.request) {
      const { held } = await locks.query()
      const names = new Set((held ?? []).map((h) => h.name))
      return new Set(ids.filter((id) => names.has(LOCK_PREFIX + id)))
    }
    // No way to ask: treat everyone as alive so nothing is ever claimed.
    if (!channel) return new Set(ids)
    const ch = channel
    const alive = new Set<string>()
    await new Promise<void>((resolve) => {
      const finish = () => { clearTimeout(timer); listeners.delete(onAlive); resolve() }
      const onAlive = (id: string) => { if (ids.includes(id)) alive.add(id); if (alive.size === ids.length) finish() }
      const timer = setTimeout(finish, REPLY_WAIT_MS)
      listeners.add(onAlive)
      ch.postMessage({ ask: ids } satisfies Msg)
    })
    return alive
  }

  // One call at a time, in the order made: a remove must not overtake a put still waiting for the lock and leave its stale draft behind.
  let line: Promise<unknown> = Promise.resolve()
  const inLine = <T>(op: () => Promise<T>): Promise<T> => {
    const p = line.then(op, op)
    line = p.catch(() => {})
    return p
  }

  return {
    put: (d) => inLine(async () => {
      await ready
      // The connection is asked for per call: one closed under us (another version upgrading) is replaced by openIDB.
      await (await openDrafts()).put('drafts', { ...d, owner: windowId, at: Date.now() } satisfies Row)
    }),
    remove: (key) => inLine(async () => {
      await (await openDrafts()).delete('drafts', [windowId, key])
    }),
    take: (key, accept = () => true) => inLine(async () => {
      const db = await openDrafts()
      const others = ((await db.getAllFromIndex('drafts', 'key', key)) as Row[]).filter((r) => r.owner !== windowId)
      const own = (await db.get('drafts', [windowId, key])) as Row | undefined
      if (own) return accept(strip(own)) ? strip(own) : undefined
      if (others.length === 0) return undefined
      await ready // a claimed draft is this window's: it must be seen alive first, or the next window takes the new owner for gone
      const asked = [...new Set(others.map((r) => r.owner))]
      const alive = await aliveOf(asked)
      // Re-read inside the transaction: of two windows claiming one draft, only one finds it still there.
      const tx = (await openDrafts()).transaction('drafts', 'readwrite') // asked for again: the wait above may have outlived the connection
      const rows = (await tx.store.index('key').getAll(key)) as Row[]
      const mine = rows.find((r) => r.owner === windowId)
      const pick = mine ?? rows.filter((r) => asked.includes(r.owner) && !alive.has(r.owner)).sort((x, y) => y.at - x.at)[0]
      // Asked here and not after: a draft claimed and then left unused would sit in this window's own slot, where its next write replaces it.
      const used = pick && accept(strip(pick))
      if (pick && used && pick !== mine) {
        await tx.store.delete([pick.owner, key])
        await tx.store.put({ ...pick, owner: windowId } satisfies Row)
      }
      await tx.done
      return pick && used ? strip(pick) : undefined
    }),
    // No `ready`: an ownerless draft says nothing about this window being here.
    // shortcut: with neither Web Locks nor BroadcastChannel nobody can ever take it (see aliveOf); only the Mac App moves tabs and it has both. Refuse here if that stops being true.
    handOver: (d) => inLine(async () => {
      const tx = (await openDrafts()).transaction('drafts', 'readwrite')
      await tx.store.delete([windowId, d.key])
      await tx.store.put({ ...d, owner: `${windowId}:moved`, at: Date.now() } satisfies Row)
      await tx.done
    }),
    close() {
      closed = true
      release()
      channel?.close()
      listeners.clear()
    },
  }
}

function strip({ owner: _owner, ...d }: Row): EditorDraft {
  return d
}
