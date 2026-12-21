// A fake host disk for the editor's disk-reconcile tests: `new` has the safe-write capability, `old` has the methods but ignores
// `expect` and sends no stamp or hash (an older daemon), `plain` has neither (In-App, local).
import type { FileMeta, FsBackend, SupportsSafeWrite, WriteExpect } from '../fs-backend'

export type DiskMode = 'new' | 'old' | 'plain'
/** `other`: put with a version of its own, so a different file that happens to share the time. */
interface Entry { bytes: Uint8Array; version: number; other?: number }
const stampOf = (e: Entry) => `s${e.version}${e.other ? `#${e.other}` : ''}`

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)
const notFound = () => Object.assign(new Error('not found'), { status: 404, fsCode: 'not_found' })
const fsFail = (fsCode: string) => Object.assign(new Error(fsCode), { status: 409, fsCode })

export function createFakeDisk(mode: DiskMode = 'new') {
  const files = new Map<string, Entry>()
  let clock = 1
  const calls: string[] = []
  const writes: Array<{ path: string; text: string; expect?: WriteExpect }> = []
  /** Runs (and is awaited) when the named call starts; a test uses it to do something while that call is in flight. */
  const hooks: Partial<Record<'stat' | 'read' | 'write', () => Promise<void> | void>> = {}
  const failures: Partial<Record<'stat' | 'read', unknown>> = {}

  const metaOf = (e: Entry): FileMeta => ({
    size: e.bytes.length, mtime: e.version,
    ...(mode === 'new' && { stamp: stampOf(e), sha256: `sha:${dec(e.bytes)}` }),
  })
  const get = (path: string) => { const e = files.get(path); if (!e) throw notFound(); return e }
  const put = (path: string, bytes: Uint8Array, version = ++clock, explicit = false) => { files.set(path, { bytes, version, ...(explicit && { other: ++clock }) }) }

  const backend = {
    id: 'fake', label: 'fake', available: () => true,
    async stat(path: string) {
      calls.push('stat'); await hooks.stat?.()
      if (failures.stat) throw failures.stat
      const e = get(path)
      return { isFile: true, isDirectory: false, size: e.bytes.length, mtime: e.version, ...(mode === 'new' && { stamp: stampOf(e) }) }
    },
    async read(path: string) { calls.push('read'); await hooks.read?.(); if (failures.read) throw failures.read; return get(path).bytes },
    async write(path: string, bytes: Uint8Array) { calls.push('write'); await hooks.write?.(); writes.push({ path, text: dec(bytes) }); put(path, bytes) },
    list: async () => [], mkdir: async () => {}, delete: async () => {}, rename: async () => {},
  } as unknown as FsBackend & Partial<SupportsSafeWrite>

  if (mode !== 'plain') {
    backend.readWithMeta = async (path) => {
      calls.push('readWithMeta'); await hooks.read?.(); if (failures.read) throw failures.read
      const e = get(path)
      return { bytes: e.bytes, meta: metaOf(e) }
    }
    backend.writeWithMeta = async (path, bytes, opts) => {
      calls.push('writeWithMeta'); await hooks.write?.()
      const expect = opts?.expect
      writes.push({ path, text: dec(bytes), expect })
      if (mode === 'new' && expect) {
        const cur = files.get(path)
        const same = cur && dec(cur.bytes) === dec(bytes)
        if (!same) {
          if ('missing' in expect && cur) throw fsFail('changed')
          if ('sha256' in expect && !cur) throw fsFail('missing')
          if ('sha256' in expect && cur && metaOf(cur).sha256 !== expect.sha256) throw fsFail('changed')
        }
      }
      put(path, bytes)
      return mode === 'new' ? metaOf(files.get(path)!) : null
    }
  }

  return {
    backend, calls, writes, hooks, failures,
    set: (path: string, text: string, version?: number) => put(path, enc(text), version ?? ++clock, version !== undefined),
    move: (from: string, to: string) => { files.set(to, get(from)); files.delete(from) },
    setBytes: (path: string, bytes: Uint8Array) => put(path, bytes),
    remove: (path: string) => { files.delete(path) },
    text: (path: string) => (files.has(path) ? dec(files.get(path)!.bytes) : undefined),
    meta: (path: string) => metaOf(get(path)),
    count: (name: string) => calls.filter((c) => c === name).length,
  }
}
