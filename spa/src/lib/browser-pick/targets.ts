// The conversations of this window a picked element can go to (spec §5.3).
import type { Pane, PaneContent } from '../../types/tab'
import { sessionBinding, selectSessionView, useSessionViewStore, type SessionView } from '../../stores/useSessionViewStore'
import { useTabStore } from '../../stores/useTabStore'
import { composerOf } from '../conversations/pane-composer'
import { hostLabel, hostLookOf } from '../host-look'
import { resolveExecutionHostId } from '../nex/resolve-host'
import { workerEndedKind } from '../nex/worker-ended'
import { readWorkerSummary } from '../nex/worker-summary'
import { paneDisplayLabelNow } from '../pane-display-label'
import type { TFunction } from '../pane-labels'
import { collectLeaves } from '../pane-tree'
import { isRefShownNow } from '../shown-hosts'

// What main's menu takes (electron/browser-pick-menu.ts).
const MAX_TARGETS = 30
const MAX_LABEL = 200

export interface PickTarget { tabId: string; paneId: string; label: string; sameTab: boolean; ready: boolean }

/** The whole condition: a conversation, not over, on a host that is shown, in a view that has an input. */
export const takesPicked = (kind: PaneContent['kind'], { view, ended, hostShown }: { view: SessionView; ended: boolean; hostShown: boolean }): boolean =>
  hostShown && !ended && (kind === 'execution' || (kind === 'tmux-session' && view !== 'terminal'))

function hostTaking(tabId: string, { id, content }: Pane): string | null {
  if (content.kind === 'tmux-session') {
    const { hostId, sessionCode, terminated } = content
    const view = selectSessionView(tabId, id, sessionBinding(hostId, sessionCode))(useSessionViewStore.getState())
    return takesPicked(content.kind, { view, ended: terminated !== undefined, hostShown: isRefShownNow(hostId) }) ? hostId : null
  }
  if (content.kind === 'execution') {
    const hostId = resolveExecutionHostId(content.host)
    const ended = workerEndedKind(readWorkerSummary(hostId, content.executionId)) !== null
    return takesPicked(content.kind, { view: 'deck', ended, hostShown: isRefShownNow(hostId) }) ? hostId : null
  }
  return null
}

/** Those of the tab of `fromPaneId` first, then in the order of the tabs. */
export function pickTargets(fromPaneId: string, t: TFunction): PickTarget[] {
  const { tabs, tabOrder } = useTabStore.getState()
  const found = tabOrder.flatMap((tabId) => {
    const panes = tabs[tabId] ? collectLeaves(tabs[tabId].layout) : []
    const sameTab = panes.some((pane) => pane.id === fromPaneId)
    return panes.flatMap((pane) => {
      const hostId = hostTaking(tabId, pane)
      if (hostId === null) return []
      return [{ tabId, paneId: pane.id, hostId, label: paneDisplayLabelNow(pane.content, t), sameTab, ready: composerOf(pane.id) !== undefined }]
    })
  })
  const twice = (label: string) => found.filter((other) => other.label === label).length > 1
  return [...found.filter((x) => x.sameTab), ...found.filter((x) => !x.sameTab)].slice(0, MAX_TARGETS).map(({ hostId, label, ...target }) => ({
    ...target,
    label: (twice(label) ? `${label} · ${hostLabel(hostId, hostLookOf(hostId))}` : label).slice(0, MAX_LABEL) || target.paneId,
  }))
}
