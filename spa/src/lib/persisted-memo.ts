// spa/src/lib/persisted-memo.ts — a Map kept in memory with a localStorage shadow, one item per key (`<name>:<key>` = {"v","at"}),
// so two windows writing different keys never overwrite each other. Reads stay synchronous (a `useState` initializer can use them).
// Another window's write or delete invalidates the cached value (the `storage` event).

export const PERSISTED_MEMO_KEEP_MS = 30 * 86_400_000

export interface PersistedMemo<T> {
  get(key: string): T | undefined
  set(key: string, value: T): void
  delete(key: string): void
  /** Every key that has an entry: the ones read or written this run AND the ones only storage holds. */
  keys(): string[]
  clear(): void
}

/** The keys of the storage items under `<name>:`; the colon keeps `a` from matching `a-b`. */
function storedKeys(name: string): string[] {
  const out: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith(`${name}:`)) out.push(k.slice(name.length + 1)) }
  } catch { /* storage unavailable */ }
  return out
}

/** `valid` says whether a value read back is usable; `toStored` drops what must not outlive this run. */
export function persistedMemo<T>(name: string, valid: (v: unknown) => v is T, toStored?: (value: T) => unknown): PersistedMemo<T> {
  const mem = new Map<string, T>()
  const id = (key: string) => `${name}:${key}`
  const readEnvelope = (key: string): { v: unknown; at: number } | undefined => {
    try {
      const text = localStorage.getItem(id(key))
      if (text === null) return undefined
      const o = JSON.parse(text) as { v?: unknown; at?: unknown } | null
      if (o && typeof o.at === 'number') return { v: o.v, at: o.at }
    } catch { /* unreadable: treated as absent */ }
    return undefined
  }
  const readStored = (key: string): { v: T; at: number } | undefined => {
    const e = readEnvelope(key)
    return e && valid(e.v) ? { v: e.v, at: e.at } : undefined
  }
  const drop = (key: string) => { try { localStorage.removeItem(id(key)) } catch { /* storage unavailable */ } }

  const cutoff = Date.now() - PERSISTED_MEMO_KEEP_MS
  for (const key of storedKeys(name)) { const e = readEnvelope(key); if (!e || e.at < cutoff) drop(key) } // a sound envelope with a value this build rejects may be a newer build's: kept until it expires

  // keys whose latest value never reached storage: an event from another window must not throw away the only copy
  const unsaved = new Set<string>()
  try {
    window.addEventListener('storage', (e) => {
      if (e.storageArea !== localStorage) return
      if (e.key === null) { for (const k of [...mem.keys()]) if (!unsaved.has(k)) mem.delete(k) }
      else if (e.key.startsWith(`${name}:`)) { const k = e.key.slice(name.length + 1); if (!unsaved.has(k)) mem.delete(k) }
    })
  } catch { /* no window */ }

  return {
    get(key) {
      if (mem.has(key)) return mem.get(key)
      const e = readStored(key)
      if (e) mem.set(key, e.v)
      return e?.v
    },
    set(key, value) {
      mem.set(key, value)
      try { localStorage.setItem(id(key), JSON.stringify({ v: toStored ? toStored(value) : value, at: Date.now() })); unsaved.delete(key) } catch { unsaved.add(key) /* quota: memory only */ }
    },
    delete(key) { mem.delete(key); unsaved.delete(key); drop(key) },
    keys: () => [...new Set([...mem.keys(), ...storedKeys(name)])],
    clear() { mem.clear(); unsaved.clear(); for (const key of storedKeys(name)) drop(key) },
  }
}
