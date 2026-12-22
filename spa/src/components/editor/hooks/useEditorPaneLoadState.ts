// spa/src/components/editor/hooks/useEditorPaneLoadState.ts
//
// Owns everything about GETTING a buffer into the store for this pane: the load
// effect, the pane-local failure surface it produces (spec 1.2 / 1.2b) and the
// retry that re-runs it.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useEditorStore, type EditorEncoding } from '../../../stores/useEditorStore'
import { getFsBackend, supportsSafeWrite, type FileMeta } from '../../../lib/fs-backend'
import { createMetadata } from '../../../lib/editor-language'
import { withTimeout } from '../../../lib/with-timeout'
import { fsErrorText } from '../../../lib/fs-error'
import { useI18nStore } from '../../../stores/useI18nStore'
import { decodeLossy, decodeText } from '../../../lib/editor-text'
import { isNotFoundError } from '../../../lib/file-open/open-file'
import { dropEditorDraft, takeEditorDraft } from '../../../lib/editor-draft-sync'
import type { EditorDraft } from '../../../lib/editor-drafts'
import type { FileSource } from '../../../types/fs'
import type { UntitledDocumentState } from '../../../types/tab'

const LOAD_TIMEOUT_MS = 30_000

/**
 * A pane-local load failure. Two shapes, because the two sources of failure carry
 * different text: `message` is a raw reason handed to us by the backend (already
 * a sentence, not translatable); `messageKey` is an i18n key for failures we
 * diagnose ourselves (spec 1.2b: no FS backend resolved at all). Keeping the key
 * unresolved until render means a locale switch retranslates the surface.
 */
export type LoadError = { message: string; messageKey?: undefined } | { messageKey: string; message?: undefined }

export interface EditorPaneLoadStateArgs {
  key: string
  source: FileSource
  sourceId: string
  filePath: string
  untitled?: UntitledDocumentState
  isUntitled: boolean
}

export interface EditorPaneLoadState {
  /** The failure produced by THIS buffer key, or null. */
  activeLoadError: LoadError | null
  /** Set instead of a buffer when the file is not UTF-8 text or is over the read limit; `size` is null when unknown. */
  unsupported: { size: number | null } | null
  /** Rejects with the backend's error so the caller can say why it failed. */
  openReadOnly: () => Promise<void>
  retryLoad: () => void
}

export function useEditorPaneLoadState({
  key,
  source,
  sourceId,
  filePath,
  untitled,
  isUntitled,
}: EditorPaneLoadStateArgs): EditorPaneLoadState {
  // Per-pane load failure (spec 1.2). Local state on purpose: the store never
  // learns about a failed load because no buffer is created for it.
  //
  // Tagged with the buffer key that produced it: a pane outlives a file switch,
  // and the load effect only clears the error AFTER the commit — so an untagged
  // error painted over the next file for a frame, offering a Retry button that
  // would actually retry that next file.
  const [loadError, setLoadError] = useState<{ key: string; error: LoadError } | null>(null)
  const activeLoadError = loadError?.key === key ? loadError.error : null
  const [unsupportedState, setUnsupportedState] = useState<{ key: string; size: number | null } | null>(null)
  const unsupported = unsupportedState?.key === key ? { size: unsupportedState.size } : null
  const [loadAttempt, setLoadAttempt] = useState(0)
  // Read at failure time so a locale switch does not re-run the load.
  const t = useI18nStore((s) => s.t)
  const tRef = useRef(t)
  useEffect(() => { tRef.current = t }, [t])

  // Load file on mount, cleanup buffer on unmount.
  // `loadAttempt` is a deps-only retry trigger (see retryLoad).
  // NOTE: the synchronous `setLoadError` calls below are the behaviour EditorPane
  // has always had; the rule only started firing once the effect moved out of the
  // large component the react-hooks compiler bailed on. The refactor preserves it
  // verbatim rather than restructuring the load surface.
  useEffect(() => {
    let stale = false
    setLoadError(null)
    setUnsupportedState(null)
    const already = useEditorStore.getState().buffers[key]
    if (already) {
      // Already loaded. A clean one may still be owed a draft that came with a tab from another window: applied only if it was made from what is shown, else it stays for the next opening.
      if (already.isDirty || already.readOnly) return
      void takeEditorDraft(key, (draft) => {
        const b = useEditorStore.getState().buffers[key]
        if (stale || !b || b.isDirty) return false
        if (draft.content === b.content) { dropEditorDraft(key); return true }
        if (draft.savedContent !== b.savedContent || draft.encoding !== b.encoding) return false
        useEditorStore.getState().updateContent(key, draft.content)
        return true
      })
      return () => { stale = true }
    }
    // A draft is taken only by a pane still here with nothing open under the key: one found while the pane left, or after the file was opened elsewhere, stays unclaimed.
    const free = () => !stale && !useEditorStore.getState().buffers[key]
    // Only an untitled pane may open an empty buffer (spec 1.2): it has no file
    // behind it yet. Everything else — including "not found" — becomes a load
    // error, because a buffer opened over an unreadable file would silently
    // truncate that file on the next save.
    if (isUntitled) {
      const open = (draft?: EditorDraft) => {
        if (!free()) return false
        useEditorStore.getState().openBuffer(key, '', createMetadata(source, filePath, untitled))
        if (draft) useEditorStore.getState().updateContent(key, draft.content)
        return true
      }
      const taking = takeEditorDraft(key, open)
      if (!taking) {
        useEditorStore.getState().openBuffer(key, '', createMetadata(source, filePath, untitled))
        return
      }
      void taking.then((draft) => { if (!draft) open() })
      return () => { stale = true }
    }

    // Spec 1.2b: no backend at all (a `local` source outside Electron, a daemon
    // source whose host was removed) used to bail out silently and leave the pane
    // spinning on "Loading…" forever. Same silent-failure class as 1.2, reached by
    // a different route — so it surfaces through the same retryable error state.
    const backend = getFsBackend(source)
    if (!backend) {
      setLoadError({ key, error: { messageKey: 'editor.load_error.no_backend' } })
      return
    }

    // The baseline must belong to the bytes shown: a daemon sends both in one read; otherwise stat BEFORE read, so a change in between leaves an older baseline.
    const loaded = withTimeout(LOAD_TIMEOUT_MS, async (signal) => {
      if (supportsSafeWrite(backend)) {
        const { bytes, meta } = await backend.readWithMeta(filePath, signal)
        return { data: bytes, baseline: meta }
      }
      const stat = await backend.stat(filePath)
      return { data: await backend.read(filePath, signal), baseline: { mtime: stat.mtime, size: stat.size } }
    })
    // A draft is looked at only once the disk has answered; it opens the buffer as the user left it, with a banner when the disk moved on.
    const openFromDraft = (draft: EditorDraft, disk: { text: string; encoding: EditorEncoding } | null, meta: FileMeta | null, deleted: boolean) => {
      const store = useEditorStore.getState()
      store.openBuffer(key, draft.savedContent, { ...createMetadata(source, filePath, untitled), encoding: draft.encoding }, draft.lastStat ?? undefined)
      store.updateContent(key, draft.content)
      store.setConflict(key, deleted || !meta
        ? { kind: 'deleted', dismissed: false }
        : { kind: 'changed', meta, disk, dismissed: false, comparing: false })
    }
    const fail = (error: unknown) => {
      // Over the read limit: the 413 carries no size, so ask stat; without one the view shows only the name.
      if ((error as { fsCode?: unknown; status?: unknown })?.fsCode === 'too_large' || (error as { status?: unknown })?.status === 413) {
        backend.stat(filePath).then((s) => s.size, () => null).then((size) => {
          if (!stale) setUnsupportedState({ key, size })
        })
        return
      }
      // The shared timeout text asks whether a write finished; a load only has to say the host is not answering.
      const timedOut = (error as { fsCode?: unknown })?.fsCode === 'timeout'
      setLoadError({ key, error: timedOut ? { messageKey: 'fs.error.network' } : { message: fsErrorText(error, tRef.current) } })
    }
    const openFromDisk = (decoded: NonNullable<ReturnType<typeof decodeText>>, baseline: FileMeta, encoding = decoded.encoding) => {
      const metadata = { ...createMetadata(source, filePath, untitled), encoding }
      useEditorStore.getState().openBuffer(key, decoded.text, metadata, baseline)
    }
    loaded
      .then(({ data, baseline }) => {
        if (stale) return
        const decoded = decodeText(data)
        const show = () => {
          if (!decoded) setUnsupportedState({ key, size: data.length })
          else openFromDisk(decoded, baseline)
        }
        const restore = (draft: EditorDraft) => {
          if (!free()) return false
          if (decoded?.text === draft.content) { dropEditorDraft(key); show() }
          else if (decoded?.text === draft.savedContent) {
            openFromDisk(decoded, baseline, draft.encoding)
            useEditorStore.getState().updateContent(key, draft.content)
          } else openFromDraft(draft, decoded && { text: decoded.text, encoding: decoded.encoding }, baseline, false)
          return true
        }
        const taking = takeEditorDraft(key, restore)
        if (!taking) return show()
        return taking.then((draft) => { if (!draft && !stale) show() })
      })
      .catch((error: unknown) => {
        if (stale) return
        const taking = isNotFoundError(error)
          ? takeEditorDraft(key, (draft) => {
              if (!free()) return false
              openFromDraft(draft, null, null, true)
              return true
            })
          : undefined
        if (!taking) return fail(error)
        void taking.then((draft) => { if (!draft && !stale) fail(error) })
      })

    return () => { stale = true }
  }, [filePath, isUntitled, key, sourceId, source, untitled, loadAttempt])

  const retryLoad = useCallback(() => {
    setLoadError(null)
    setLoadAttempt((attempt) => attempt + 1)
  }, [])

  // The key this mounted pane shows right now; null once it is gone.
  const shownKeyRef = useRef<string | null>(null)
  useEffect(() => {
    shownKeyRef.current = key
    return () => { shownKeyRef.current = null }
  }, [key])

  const openReadOnly = useCallback(async () => {
    const backend = getFsBackend(source)
    if (!backend) throw new Error(tRef.current('editor.load_error.no_backend'))
    const data = await backend.read(filePath, undefined, { head: true })
    // Closed or moved to another file meanwhile: an ownerless read-only buffer would keep the file read-only on its next open.
    if (shownKeyRef.current !== key) return
    useEditorStore.getState().openBuffer(key, decodeLossy(data), { ...createMetadata(source, filePath, untitled), readOnly: true })
  }, [filePath, key, source, untitled])

  return { activeLoadError, unsupported, openReadOnly, retryLoad }
}
