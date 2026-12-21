// What the conflict banner's buttons do. Every action reads the buffer and its conflict when it runs, not when it was rendered:
// the banner may be several keystrokes, or a newer look at the disk, behind.
import { useCallback, useState } from 'react'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { usePlaceholderFilesStore } from '../../../stores/usePlaceholderFilesStore'
import { getFsBackend } from '../../../lib/fs-backend'
import { writeAndBaseline } from '../../../lib/guarded-write'
import { enqueueFileJob } from '../../../lib/editor-file-queue'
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
  // An overwrite on its way: the banner's other answers are off until it is settled, or a reload could land under a write already sent.
  const [busy, setBusy] = useState(false)
  const reload = useCallback(() => {
    const s = useEditorStore.getState()
    const c = s.buffers[key]?.conflict
    if (c?.kind === 'changed' && c.disk) s.reloadBuffer(key, c.disk.text, c.meta, c.disk.encoding)
  }, [key])

  const keepMine = useCallback(() => {
    const s = useEditorStore.getState()
    const c = s.buffers[key]?.conflict
    if (c) s.setConflict(key, c.kind === 'changed' ? { ...c, dismissed: true, comparing: false } : { ...c, dismissed: true })
  }, [key])

  const toggleCompare = useCallback(() => {
    const s = useEditorStore.getState()
    const c = s.buffers[key]?.conflict
    if (c?.kind === 'changed' && c.disk) s.setConflict(key, { ...c, comparing: !c.comparing })
  }, [key])

  const overwrite = useCallback(() => {
    setBusy(true)
    return enqueueFileJob(key, filePath, async (ctx) => {
      const toast = (messageKey: string, params?: Record<string, string>) => useUndoToast.getState().show(t(messageKey, params))
      const buf = useEditorStore.getState().buffers[ctx.key]
      const conflict = buf?.conflict
      if (!buf || !conflict) return
      const backend = getFsBackend(source)
      if (!backend) {
        toast('editor.save.failed', { reason: t('editor.load_error.no_backend') })
        return
      }
      // Only the write decides the outcome, as in `writeBuffer`; what follows it is the same as after a save.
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
      useEditorStore.getState().markSaved(ctx.key, newStat, buf.content)
      recordRecentFile({ kind: 'editor', source, filePath: ctx.filePath })
      useEditorStore.getState().setShowDiff(paneId, false)
      toast('editor.save.saved', { name: fileName(ctx.filePath) })
    }).finally(() => setBusy(false))
  }, [key, filePath, paneId, source, t])

  return { reload, keepMine, toggleCompare, overwrite, busy }
}
