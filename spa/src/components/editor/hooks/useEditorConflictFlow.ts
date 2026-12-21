// What the conflict banner's buttons do. Every action reads the buffer and its conflict when it runs, not when it was rendered:
// the banner may be several keystrokes, or a newer look at the disk, behind.
import { useCallback } from 'react'
import { useEditorStore } from '../../../stores/useEditorStore'
import { enqueueFileJob, type FileJobContext } from '../../../lib/editor-file-queue'
import { guardedSave } from '../../../lib/editor-guarded-save'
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

  /** The write itself, in the file's line: conditional on the version the banner shows, and not sent again when refused. */
  const write = useCallback(async (ctx: FileJobContext) => {
    const conflict = useEditorStore.getState().buffers[ctx.key]?.conflict
    if (!conflict) return
    await guardedSave({ source, ctx, paneId, t, expected: () => (conflict.kind === 'deleted' ? 'missing' : conflict.meta) })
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
