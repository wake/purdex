// spa/src/components/file-tree/FilesButton.tsx — the status row's button that opens / closes the files panel (the session's file tree).
import { useEffect } from 'react'
import { FolderOpen } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { selectFsTreeV1, useNexHostStore } from '../../stores/useNexHostStore'
import { closePanel, conversationBinding, openPanel, usePanel } from '../../lib/conversations/panel-memory'

export function FilesButton({ paneKey, hostId, sessionId, sessionCode }: { paneKey: string; hostId: string; sessionId: string; sessionCode: string }) {
  const t = useI18nStore((s) => s.t)
  const capable = useNexHostStore(selectFsTreeV1(hostId))
  const binding = conversationBinding(hostId, sessionId)
  const content = usePanel(paneKey, binding)?.content
  const pressed = content?.kind === 'files'
  // The conversation can outlive its tmux session (a rebuild): an open tree of the old one is closed, as the changes
  // panel is when its conversation changes; the button opens the current one.
  const stale = content?.kind === 'files' && (content.hostId !== hostId || content.sessionCode !== sessionCode)
  useEffect(() => {
    if (stale) closePanel(paneKey)
  }, [stale, paneKey])
  if (!capable) return null
  return (
    <button type="button" data-testid="files-button" aria-label={t('file_tree.panel_title')} aria-pressed={pressed}
      onClick={() => (pressed ? closePanel(paneKey) : openPanel(paneKey, binding, { kind: 'files', hostId, sessionCode }, { keepBack: true }))}
      className={`flex shrink-0 cursor-pointer items-center ${pressed ? 'text-accent' : 'text-text-muted hover:text-text-primary'}`}>
      <FolderOpen size={14} />
    </button>
  )
}
