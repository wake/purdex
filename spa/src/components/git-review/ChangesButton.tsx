// spa/src/components/git-review/ChangesButton.tsx — the status row's button that opens / closes the changes panel (spec §4.1).
import { GitDiff } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { selectGitFileV1, useNexHostStore } from '../../stores/useNexHostStore'
import { closePanel, conversationBinding, openPanel, usePanel } from '../../lib/conversations/panel-memory'

export function ChangesButton({ paneKey, hostId, sessionId }: { paneKey: string; hostId: string; sessionId: string }) {
  const t = useI18nStore((s) => s.t)
  const capable = useNexHostStore(selectGitFileV1(hostId))
  const binding = conversationBinding(hostId, sessionId)
  const pressed = usePanel(paneKey, binding)?.content.kind === 'changes'
  if (!capable) return null
  return (
    <button type="button" data-testid="changes-button" aria-label={t('panel.changes')} aria-pressed={pressed}
      onClick={() => (pressed ? closePanel(paneKey) : openPanel(paneKey, binding, { kind: 'changes' }, { keepBack: true }))}
      className={`flex shrink-0 cursor-pointer items-center ${pressed ? 'text-accent' : 'text-text-muted hover:text-text-primary'}`}>
      <GitDiff size={14} />
    </button>
  )
}
