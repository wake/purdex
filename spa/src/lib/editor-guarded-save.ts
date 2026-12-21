import { getFsBackend, type FileMeta } from './fs-backend'
import { writeAndBaseline } from './guarded-write'
import { reconcileCore } from './editor-reconcile'
import { recordRecentFile } from './recent-files/record-recent-file'
import { fsErrorText } from './fs-error'
import { encodeText } from './editor-text'
import type { FileJobContext } from './editor-file-queue'
import { useEditorStore } from '../stores/useEditorStore'
import { useUndoToast } from '../stores/useUndoToast'
import { usePlaceholderFilesStore } from '../stores/usePlaceholderFilesStore'
import { fileName } from '../components/editor/editor-pane-naming'
import type { FileSource } from '../types/fs'

export interface GuardedSaveArgs {
  source: FileSource
  ctx: FileJobContext
  paneId: string
  t: (key: string, params?: Record<string, string>) => string
  /** The version the write is conditional on, taken from the buffer when it is sent (again, on a resend). */
  expected: (buf: { lastStat: FileMeta | null }) => FileMeta | 'missing' | undefined
  /** After a refusal that the look settles without a conflict and leaves the buffer dirty, send once more on the new baseline. */
  resend?: boolean
}

/**
 * A save in the file's line: write on the condition, look again when it is refused, and finish like any save.
 * Only the write decides the outcome; a refusal (`changed`, `missing`) is no failure, the banner says what is left.
 */
export async function guardedSave({ source, ctx, paneId, t, expected, resend }: GuardedSaveArgs): Promise<void> {
  const toast = (messageKey: string, params?: Record<string, string>) => useUndoToast.getState().show(t(messageKey, params))
  const store = useEditorStore.getState
  let buf = store().buffers[ctx.key]
  if (!buf) return
  const backend = getFsBackend(source)
  if (!backend) {
    toast('editor.save.failed', { reason: t('editor.load_error.no_backend') })
    return
  }
  let newStat: FileMeta | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      newStat = await writeAndBaseline(backend, ctx.filePath, encodeText(buf.content, buf.encoding), expected(buf))
      break
    } catch (err) {
      const code = (err as { fsCode?: unknown })?.fsCode
      if (code !== 'changed' && code !== 'missing') {
        // No answer: the bytes may be on disk. Remember what was sent so a later look can tell its own write from someone else's.
        // Only for the buffer that sent it: one opened since was loaded on its own and never had this text.
        const unknown = code === 'timeout' || err instanceof TypeError
        if (resend && unknown && store().buffers[ctx.key]?.modelId === buf.modelId) store().setLastSent(ctx.key, buf.content)
        toast('editor.save.failed', { reason: fsErrorText(err, t) })
        return
      }
      await reconcileCore(source, ctx.key, ctx.filePath)
      const now = store().buffers[ctx.key]
      // Gone, replaced, in conflict or clean: the banner says it, or the disk already has this text.
      if (!now || now.modelId !== buf.modelId || now.conflict || !now.isDirty) return
      if (!resend || attempt > 0) {
        // The host refused and the disk gives no reason: say so.
        toast('editor.save.failed', { reason: fsErrorText(err, t) })
        return
      }
      buf = now
    }
  }
  usePlaceholderFilesStore.getState().unregister(source, ctx.filePath)
  recordRecentFile({ kind: 'editor', source, filePath: ctx.filePath })
  // Closed and opened again meanwhile: this was not that buffer's save. It was loaded on its own, so it is settled against the disk as it is now.
  if (store().buffers[ctx.key]?.modelId !== buf.modelId) {
    await reconcileCore(source, ctx.key, ctx.filePath)
    return
  }
  store().markSaved(ctx.key, newStat, buf.content)
  store().setShowDiff(paneId, false)
  toast('editor.save.saved', { name: fileName(ctx.filePath) })
}
