import { supportsSafeWrite, type FileMeta, type FsBackend, type WriteExpect } from './fs-backend'
import { isNotFoundError } from './file-open/open-file'
import { withTimeout, FS_TIMEOUT_MS } from './with-timeout'

/** Two looks at one file are the same version: by stamp when either side has one (the same time and size prove nothing then), else by mtime and size. */
export function sameDisk(a: { mtime: number; size: number; stamp?: string }, b: { mtime: number; size: number; stamp?: string }): boolean {
  return a.stamp || b.stamp ? a.stamp === b.stamp : a.mtime === b.mtime && a.size === b.size
}

const refused = (fsCode: 'changed' | 'missing') => Object.assign(new Error(`The file on disk is ${fsCode === 'changed' ? 'not the version expected' : 'gone'}`), { fsCode })

/** The check a backend cannot make atomically: stat, then compare. shortcut: the gap before the write is one round trip, until every host enforces `expect`. */
async function checkOnDisk(backend: FsBackend, path: string, expected: FileMeta | 'missing'): Promise<void> {
  try {
    const stat = await backend.stat(path)
    if (expected === 'missing' || !sameDisk(expected, stat)) throw refused('changed')
  } catch (err) {
    if (expected !== 'missing' && isNotFoundError(err)) throw refused('missing')
    if (expected === 'missing' && isNotFoundError(err)) return
    throw err
  }
}

/** Writes `bytes` only if the file on disk is still `expected`, else rejects with fsCode `changed` or `missing`. The host holds the condition when it can; where it cannot, a stat just before the write does (`checkOnDisk` says what that leaves open). */
export async function guardedWrite(
  backend: FsBackend, path: string, bytes: Uint8Array, expected: FileMeta | 'missing', signal?: AbortSignal,
): Promise<FileMeta | null> {
  const expect: WriteExpect | undefined = expected === 'missing' ? { missing: true } : expected.sha256 ? { sha256: expected.sha256 } : undefined
  // An older daemon has the write method but ignores `expect`, and 'missing' carries no hash to tell it apart: always stat for those.
  if (!expect || expected === 'missing' || !supportsSafeWrite(backend)) await checkOnDisk(backend, path, expected)
  return put(backend, path, bytes, expect, signal)
}

function put(backend: FsBackend, path: string, bytes: Uint8Array, expect: WriteExpect | undefined, signal?: AbortSignal): Promise<FileMeta | null> {
  return supportsSafeWrite(backend)
    ? backend.writeWithMeta(path, bytes, { ...(expect && { expect }), signal })
    : backend.write(path, bytes).then(() => null)
}

/**
 * The write's response is the new baseline; without one, a best-effort stat. `expected` makes it a guarded write.
 *
 * A successful write means the bytes are on disk, so a failed stat (flaky link,
 * host just removed) must NOT be reported as a failed save. `undefined` makes
 * `markSaved` keep mtime and size and drop the stamp and hash it can no longer vouch for.
 */
export async function writeAndBaseline(backend: FsBackend, path: string, bytes: Uint8Array, expected?: FileMeta | 'missing'): Promise<FileMeta | undefined> {
  const meta = await withTimeout(FS_TIMEOUT_MS, (signal) => expected
    ? guardedWrite(backend, path, bytes, expected, signal)
    : put(backend, path, bytes, undefined, signal))
  if (meta) return meta
  try {
    const stat = await withTimeout(FS_TIMEOUT_MS, () => backend.stat(path))
    return { mtime: stat.mtime, size: stat.size }
  } catch {
    return undefined
  }
}
