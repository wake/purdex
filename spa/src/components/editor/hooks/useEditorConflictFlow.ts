// What the conflict banner's buttons do. Every action reads the buffer and its conflict when it runs, not when it was rendered:
// the banner may be several keystrokes, or a newer look at the disk, behind.
import { useCallback } from 'react'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { usePlaceholderFilesStore } from '../../../stores/usePlaceholderFilesStore'
import { getFsBackend } from '../../../lib/fs-backend'
import { writeAndBaseline } from '../../../lib/guarded-write'
import { enqueueFileJob, type FileJobContext } from '../../../lib/editor-file-queue'
import { reconcileCore } from '../../../lib/editor-reconcile'
import { recordRecentFile } from '../../../lib/recent-files/record-recent-file'
import { fsErrorText } from '../../../lib/fs-error'
import { encodeText } from '../../../lib/editor-text'
import { fileName } from '../editor-pane-naming'
import type { FileMeta } from '../../../lib/fs-backend'
import type { FileSource } from '../../../types/fs'

export interface EditorConflictFlowArgs {
  key: string
  source: FileSource
  filePath: string
  paneId: string
  t: (key: string, params?: Record<string, string>) => string
}

export function useEditorConflictFlow({ key, source, filePath, paneId, t }: EditorConflictFlowArgs) {
  /** The conflict as it is now, unless an overwrite is on its way: then every answer waits for it. */
  const open = useCallback(() => {
    const c = useEditorStore.getState().buffers[key]?.conflict
    return c && !c.writing ? c : undefined
  }, [key])

  const reload = useCallback(() => {
    const c = open()
    if (c?.kind === 'changed' && c.disk) useEditorStore.getState().reloadBuffer(key, c.disk.text, c.meta, c.disk.encoding)
  }, [key, open])

  const keepMine = useCallback(() => {
    const c = open()
    if (c) useEditorStore.getState().setConflict(key, c.kind === 'changed' ? { ...c, dismissed: true, comparing: false } : { ...c, dismissed: true })
  }, [key, open])

  const toggleCompare = useCallback(() => {
    const c = open()
    if (c?.kind === 'changed' && c.disk) useEditorStore.getState().setConflict(key, { ...c, comparing: !c.comparing })
  }, [key, open])

  /** The write itself, in the file's line. Only the write decides the outcome, as in `writeBuffer`; what follows it is the same as after a save. */
  const write = useCallback(async (ctx: FileJobContext) => {
    const toast = (messageKey: string, params?: Record<string, string>) => useUndoToast.getState().show(t(messageKey, params))
    const buf = useEditorStore.getState().buffers[ctx.key]
    const conflict = buf?.conflict
    if (!buf || !conflict) return
    const backend = getFsBackend(source)
    if (!backend) {
      toast('editor.save.failed', { reason: t('editor.load_error.no_backend') })
      return
    }
    let newStat: FileMeta | undefined
    try {
      newStat = await writeAndBaseline(
        backend, ctx.filePath, encodeText(buf.content, buf.encoding),
        conflict.kind === 'deleted' ? 'missing' : conflict.meta,
      )
    } catch (err) {
      const code = (err as { fsCode?: unknown })?.fsCode
      // Refused: the disk moved on since the banner. Not a failure; look again and the banner shows the new state.
      if (code === 'changed' || code === 'missing') await reconcileCore(source, ctx.key, ctx.filePath)
      else toast('editor.save.failed', { reason: fsErrorText(err, t) })
      return
    }
    usePlaceholderFilesStore.getState().unregister(source, ctx.filePath)
    recordRecentFile({ kind: 'editor', source, filePath: ctx.filePath })
    // Closed and opened again meanwhile: this was not that buffer's save. It was loaded on its own, so it is settled against the disk as it is now.
    if (useEditorStore.getState().buffers[ctx.key]?.modelId !== buf.modelId) {
      await reconcileCore(source, ctx.key, ctx.filePath)
      return
    }
    useEditorStore.getState().markSaved(ctx.key, newStat, buf.content)
    useEditorStore.getState().setShowDiff(paneId, false)
    toast('editor.save.saved', { name: fileName(ctx.filePath) })
  }, [paneId, source, t])

  const overwrite = useCallback(async () => {
    const asked = open()
    if (!asked) return
    useEditorStore.getState().setConflict(key, { ...asked, writing: true })
    await enqueueFileJob(key, filePath, async (ctx) => {
      try {
        await write(ctx)
      } finally {
        // Refused or failed: the banner answers again. A successful write has dropped the conflict altogether.
        const left = useEditorStore.getState().buffers[ctx.key]?.conflict
        if (left?.writing) useEditorStore.getState().setConflict(ctx.key, { ...left, writing: false })
      }
    })
  }, [key, filePath, open, write])

  return { reload, keepMine, toggleCompare, overwrite }
}
