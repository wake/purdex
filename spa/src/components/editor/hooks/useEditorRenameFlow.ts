// spa/src/components/editor/hooks/useEditorRenameFlow.ts
//
// Owns the naming popover's submit path: the in-editor rename (in-app, remote and
// untitled variants) and the recent-files remap it has to keep in step. In `save`
// mode the popover is really a first save, so it delegates straight back to the
// save flow.
import { useCallback } from 'react'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useRecentFilesStore } from '../../../stores/useRecentFilesStore'
import { usePlaceholderFilesStore } from '../../../stores/usePlaceholderFilesStore'
import { getFsBackend, type FileMeta, type FsBackend } from '../../../lib/fs-backend'
import { isNotFoundError } from '../../../lib/file-open/open-file'
import { fsErrorText } from '../../../lib/fs-error'
import { enqueueFileJob, type FileJobContext } from '../../../lib/editor-file-queue'
import { withTimeout, FS_TIMEOUT_MS } from '../../../lib/with-timeout'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createMetadata } from '../../../lib/editor-language'
import { displayName, isCaseOnlyRename, isInvalidRename, renamePath, renameWarningMessage } from '../editor-pane-naming'
import type { RenamePopoverControls, RenamePopoverMode } from './useRenamePopoverState'
import type { FileSource } from '../../../types/fs'
import type { UntitledDocumentState } from '../../../types/tab'

export interface EditorRenameFlowArgs {
  key: string
  source: FileSource
  filePath: string
  renameMode: RenamePopoverMode
  saveUntitledBuffer: (name: string) => Promise<void>
  popover: RenamePopoverControls
  t: (key: string, params?: Record<string, string>) => string
}

export interface EditorRenameFlow {
  handleRenameSubmit: (nextName: string) => Promise<void>
}

const PROBE_TIMEOUT_MS = 5_000

/**
 * The answer was lost, not necessarily the rename: staying on the old path would make the next save create it again.
 * shortcut: a rename that only lands after this check goes unnoticed, until saves send `expect` (phase 1b2).
 */
async function renamedAnyway(backend: FsBackend, from: string, to: string, baseline: FileMeta, error: unknown): Promise<boolean> {
  if ((error as { fsCode?: unknown })?.fsCode !== 'timeout' && !(error instanceof TypeError)) return false
  const probe = (path: string) => withTimeout(PROBE_TIMEOUT_MS, () => backend.stat(path))
  const gone = await probe(from).then(() => false, isNotFoundError)
  // A rename keeps mtime and size; anything else at the new name is someone else's file, which the next save must not overwrite.
  return gone && probe(to).then((s) => s.mtime === baseline.mtime && s.size === baseline.size, () => false)
}

export function useEditorRenameFlow({
  key,
  source,
  filePath,
  renameMode,
  saveUntitledBuffer,
  popover,
  t,
}: EditorRenameFlowArgs): EditorRenameFlow {
  // Everything below runs at the rename's turn in the file's line, on the state of that moment.
  const renameNow = useCallback(async (nextName: string, { key, filePath, moveTo, waitForKey }: FileJobContext) => {
    const currentBuffer = useEditorStore.getState().buffers[key]
    if (!currentBuffer || currentBuffer.readOnly) return
    const currentName = displayName(filePath, currentBuffer.untitled)

    if (isInvalidRename(nextName)) {
      popover.setWarning('Invalid file name')
      return
    }

    if (nextName === currentName) {
      popover.close()
      return
    }

    const nextPath = renamePath(filePath, nextName, currentBuffer.untitled)
    const nextKey = bufferKey(source, nextPath)
    if (nextKey !== key && useEditorStore.getState().buffers[nextKey]) {
      popover.setWarning(t('fs.error.exists'))
      return
    }

    if (currentBuffer.untitled) {
      const nextUntitled: UntitledDocumentState = {
        ...currentBuffer.untitled,
        name: nextName,
        hasBeenRenamed: true,
      }
      useTabStore.getState().renameEditorPanes(source, filePath, nextPath, { untitled: nextUntitled })
      const nextMetadata = currentBuffer.languageSource === 'manual'
        ? { language: currentBuffer.language, languageSource: 'manual' as const, untitled: nextUntitled }
        : createMetadata(source, nextPath, nextUntitled)
      useEditorStore.getState().renameBuffer(key, nextKey, nextMetadata)
      moveTo(nextKey, nextPath)
      popover.close()
      return
    }

    const backend = getFsBackend(source)
    // Same silent-failure class as T1.2b: without a backend the rename cannot
    // happen, and returning quietly dismissed the popover as if it had.
    if (!backend) {
      popover.setWarning(t('editor.load_error.no_backend'))
      return
    }

    // A line still running under the new name may be creating that file, so wait before asking whether the name is free.
    await waitForKey(nextKey)
    if (!isCaseOnlyRename(filePath, nextPath)) {
      try {
        await withTimeout(FS_TIMEOUT_MS, () => backend.stat(nextPath))
        popover.setWarning(t('fs.error.exists'))
        return
      } catch (error) {
        // Only "not found" means the target is free: the daemon's rename overwrites, so any other failure must stop here.
        if (!isNotFoundError(error)) {
          popover.setWarning(fsErrorText(error, t))
          return
        }
      }
    }

    try {
      const baseline = currentBuffer.lastStat
      if (baseline) {
        await withTimeout(FS_TIMEOUT_MS, (signal) => backend.rename(filePath, nextPath, signal)).catch(async (error: unknown) => {
          if (!await renamedAnyway(backend, filePath, nextPath, baseline, error)) throw error
        })
      }
      useTabStore.getState().renameEditorPanes(source, filePath, nextPath)
      const nextMetadata = currentBuffer?.languageSource === 'manual'
        ? { language: currentBuffer.language, languageSource: 'manual' as const }
        : createMetadata(source, nextPath)
      useEditorStore.getState().renameBuffer(key, nextKey, nextMetadata)
      moveTo(nextKey, nextPath)
      // T3.2: the in-editor rename is the third path-mutating call site (the
      // other two go through `applyPathMutation`), and the ONLY one a remote file
      // can take — `source` carries the daemon host, so the remap stays scoped
      // to that host's entries.
      useRecentFilesStore.getState().renamePath(source, filePath, nextPath)
      // T5.1: a rename ends the placeholder life permanently — and this is the
      // likeliest rename of one (reserve a new file from the editor, then name
      // it). Dropping BOTH ends keeps a stale entry from lingering at the old
      // path, where a later file of the same name would inherit it.
      usePlaceholderFilesStore.getState().unregister(source, filePath)
      usePlaceholderFilesStore.getState().unregister(source, nextPath)
      popover.close()
    } catch (error) {
      popover.setWarning(renameWarningMessage(error, t))
    }
  }, [popover, source, t])

  const handleRenameSubmit = useCallback(async (nextName: string) => {
    if (renameMode === 'save') {
      // Only a buffer that is still there and writable can be saved, as before.
      const buffer = useEditorStore.getState().buffers[key]
      if (!buffer || buffer.readOnly) return
      await saveUntitledBuffer(nextName)
      return
    }
    await enqueueFileJob(key, filePath, (ctx) => renameNow(nextName, ctx))
  }, [filePath, key, renameMode, renameNow, saveUntitledBuffer])

  return { handleRenameSubmit }
}
