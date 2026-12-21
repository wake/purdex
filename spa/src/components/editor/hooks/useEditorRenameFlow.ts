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
import { getFsBackend } from '../../../lib/fs-backend'
import { isNotFoundError } from '../../../lib/file-open/open-file'
import { fsErrorText } from '../../../lib/fs-error'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createMetadata } from '../../../lib/editor-language'
import { isCaseOnlyRename, isInvalidRename, renamePath, renameWarningMessage } from '../editor-pane-naming'
import type { RenamePopoverControls, RenamePopoverMode } from './useRenamePopoverState'
import type { FileSource } from '../../../types/fs'
import type { UntitledDocumentState } from '../../../types/tab'

export interface EditorRenameFlowArgs {
  key: string
  source: FileSource
  filePath: string
  currentName: string
  renameMode: RenamePopoverMode
  saveUntitledBuffer: (name: string) => Promise<void>
  popover: RenamePopoverControls
  t: (key: string, params?: Record<string, string>) => string
}

export interface EditorRenameFlow {
  handleRenameSubmit: (nextName: string) => Promise<void>
}

export function useEditorRenameFlow({
  key,
  source,
  filePath,
  currentName,
  renameMode,
  saveUntitledBuffer,
  popover,
  t,
}: EditorRenameFlowArgs): EditorRenameFlow {
  const handleRenameSubmit = useCallback(async (nextName: string) => {
    const currentBuffer = useEditorStore.getState().buffers[key]
    if (!currentBuffer || currentBuffer.readOnly) return

    if (renameMode === 'save') {
      await saveUntitledBuffer(nextName)
      return
    }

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

    if (!isCaseOnlyRename(filePath, nextPath)) {
      try {
        await backend.stat(nextPath)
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
      if (currentBuffer?.lastStat) {
        await backend.rename(filePath, nextPath)
      }
      useTabStore.getState().renameEditorPanes(source, filePath, nextPath)
      const nextMetadata = currentBuffer?.languageSource === 'manual'
        ? { language: currentBuffer.language, languageSource: 'manual' as const }
        : createMetadata(source, nextPath)
      useEditorStore.getState().renameBuffer(key, nextKey, nextMetadata)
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
  }, [currentName, filePath, key, popover, renameMode, saveUntitledBuffer, source, t])

  return { handleRenameSubmit }
}
