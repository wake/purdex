// spa/src/components/file-tree/FilesButton.tsx — the status row's button that opens / closes the files panel (the session's file tree).
import { FolderOpen } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { selectFsTreeV1, useNexHostStore } from '../../stores/useNexHostStore'
import { closePanel, conversationBinding, openPanel, useCloseStaleFilesPanel, usePanel } from '../../lib/conversations/panel-memory'

export function FilesButton({ paneKey, hostId, sessionId, sessionCode }: { paneKey: string; hostId: string; sessionId: string; sessionCode: string }) {
  const t = useI18nStore((s) => s.t)
  const capable = useNexHostStore(selectFsTreeV1(hostId))
  const binding = conversationBinding(hostId, sessionId)
  const pressed = usePanel(paneKey, binding)?.content.kind === 'files'
  useCloseStaleFilesPanel(paneKey, binding, hostId, sessionCode)
  if (!capable) return null
  return (
    <button type="button" data-testid="files-button" aria-label={t('file_tree.panel_title')} aria-pressed={pressed}
      onClick={() => (pressed ? closePanel(paneKey) : openPanel(paneKey, binding, { kind: 'files', hostId, sessionCode }, { keepBack: true }))}
      className={`flex shrink-0 cursor-pointer items-center ${pressed ? 'text-accent' : 'text-text-muted hover:text-text-primary'}`}>
      <FolderOpen size={14} />
    </button>
  )
}
