import { getFsBackend, supportsSafeWrite, type FileMeta } from './fs-backend'
import { isNotFoundError } from './file-open/open-file'
import { withTimeout } from './with-timeout'
import { enqueueFileJob } from './editor-file-queue'
import { decodeText } from './editor-text'
import { sameDisk } from './guarded-write'
import { useEditorStore, type EditorEncoding } from '../stores/useEditorStore'
import { usePlaceholderFilesStore } from '../stores/usePlaceholderFilesStore'
import type { FileSource } from '../types/fs'

const LOOK_TIMEOUT_MS = 30_000

const tooLarge = (err: unknown) => (err as { fsCode?: unknown })?.fsCode === 'too_large' || (err as { status?: unknown })?.status === 413

/**
 * Compares one buffer with its file and settles what can be settled without asking (spec 5.2, the six steps);
 * what cannot becomes `conflict` on the buffer. An error that is no verdict, or a host that does not answer, changes nothing.
 *
 * Not queued: a save that is already in the file's line calls this when its write is refused. Everyone else uses `reconcileWithDisk`.
 */
export async function reconcileCore(source: FileSource, key: string, filePath: string): Promise<void> {
  try {
    await withTimeout(LOOK_TIMEOUT_MS, (signal) => look(source, key, filePath, signal))
  } catch { /* no verdict */ }
}

async function look(source: FileSource, key: string, filePath: string, signal: AbortSignal): Promise<void> {
  const store = useEditorStore.getState
  // The buffer this look is about: one closed and opened again under the same key is another, loaded from a newer disk than these answers.
  const asked = store().buffers[key]?.modelId
  // Read again after every await: the user may have typed, renamed or closed meanwhile, and a late answer must not change anything.
  const live = () => {
    const buf = signal.aborted ? undefined : store().buffers[key]
    return buf && buf.modelId === asked && !buf.readOnly && !buf.untitled && buf.lastStat ? { ...buf, lastStat: buf.lastStat } : undefined
  }
  const gone = () => { if (live() && live()!.conflict?.kind !== 'deleted') store().setConflict(key, { kind: 'deleted', dismissed: false }) }
  const changed = (meta: FileMeta, disk: { text: string; encoding: EditorEncoding } | null) => {
    const prev = live()?.conflict
    const was = prev?.kind === 'changed' ? prev : undefined
    store().setConflict(key, {
      kind: 'changed', meta, disk,
      // "Keep mine" was said about this disk content: a different one asks again. Typing on does not; the next save does (spec 5.2).
      dismissed: !!was?.dismissed && !!disk && was.disk?.text === disk.text && was.disk.encoding === disk.encoding,
      comparing: !!was?.comparing && !!disk,
    })
  }

  const backend = getFsBackend(source)
  if (!backend || !live()) return

  let stat
  try {
    stat = await backend.stat(filePath)
  } catch (err) {
    if (isNotFoundError(err)) gone() // step 2: only "not found" means deleted
    return
  }
  let buf = live()
  if (!buf) return
  if (sameDisk(buf.lastStat, stat)) { // step 1
    if (buf.conflict) store().setConflict(key, null)
    return
  }
  if (buf.conflict?.kind === 'changed' && sameDisk(buf.conflict.meta, stat)) return // the version the banner already shows
  // Someone else wrote this file: an untouched placeholder is no longer ours to delete unasked (T5.1). Decided on the stat, not the bytes.
  usePlaceholderFilesStore.getState().unregister(source, filePath)

  let bytes: Uint8Array
  // Without the capability the baseline is the stat taken BEFORE the read, so a change in between leaves an older one.
  let meta: FileMeta = { mtime: stat.mtime, size: stat.size, ...(stat.stamp && { stamp: stat.stamp }) }
  try {
    if (supportsSafeWrite(backend)) ({ bytes, meta } = await backend.readWithMeta(filePath, signal))
    else bytes = await backend.read(filePath, signal)
  } catch (err) {
    if (isNotFoundError(err)) gone()
    else if (tooLarge(err)) changed(meta, null)
    return
  }
  buf = live()
  if (!buf) return
  const decoded = decodeText(bytes)
  if (!decoded) return changed(meta, null) // not text any more: nothing to reload into the editor
  const holds = (text: string) => decoded.text === text && decoded.encoding === buf.encoding
  if (holds(buf.savedContent)) { // step 3: only the time changed
    store().setBaseline(key, meta)
    if (buf.conflict) store().setConflict(key, null)
  } else if (holds(buf.content)) { // step 4: the disk already has what the buffer has
    store().markSaved(key, meta, decoded.text)
  } else if (buf.lastSent !== undefined && holds(buf.lastSent)) { // step 4, for a save whose answer was lost: it did land, what was typed since stays dirty
    store().markSaved(key, meta, decoded.text)
  } else if (!buf.isDirty && buf.conflict?.kind !== 'deleted') { // step 5; with the file gone the buffer is the only copy of its text, so what comes back differently asks
    store().reloadBuffer(key, decoded.text, meta, decoded.encoding)
  } else { // step 6
    changed(meta, decoded)
  }
}

const waiting = new Map<string, Promise<void>>()

/** Takes its turn in the file's line, so a save in flight is over first and its own write is the baseline by then. One look waiting per file is enough. */
export function reconcileWithDisk(key: string, source: FileSource, filePath: string): Promise<void> {
  const queued = waiting.get(key)
  if (queued) return queued
  let started = false
  const done = enqueueFileJob(key, filePath, (ctx) => {
    started = true
    waiting.delete(key)
    return reconcileCore(source, ctx.key, ctx.filePath)
  })
  if (!started) waiting.set(key, done)
  return done
}
