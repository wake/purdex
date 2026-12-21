// spa/src/components/git-review/ChangesPanel.tsx — the right panel's changes content (spec §4.2).
import { changesKey } from '../../lib/git-review/changes-memory'
import { stepsDone } from '../../lib/git-review/steps-done'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'
import { useChangesRefresh } from '../../hooks/useChangesRefresh'

interface Props {
  paneKey: string
  /** `conversationBinding`: host + session id. */
  binding: string
  visible: boolean
  status: string
  turns: PanelTurn[]
}

export function ChangesPanel({ paneKey, binding, visible, status, turns }: Props) {
  const [hostId, sessionId] = binding.split('\0')
  useChangesRefresh({ key: changesKey(paneKey, binding), hostId, sessionId, visible, running: status === 'running', stepsDone: stepsDone(turns) })
  return <div data-testid="changes-panel" />
}
