// The conversations of this window a picked element can go to (spec §5.3).
import type { Pane, PaneContent } from '../../types/tab'
import { sessionBinding, selectSessionView, useSessionViewStore, type SessionView } from '../../stores/useSessionViewStore'
import { useExecutionListStore } from '../../stores/useExecutionListStore'
import { useExecutionStore } from '../../stores/useExecutionStore'
import { useAgentStore } from '../../stores/useAgentStore'
import { conversationKey, useConversationStore } from '../../stores/useConversationStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useTabStore } from '../../stores/useTabStore'
import { compositeKey } from '../composite-key'
import { knownWithoutConversation } from '../conversations/known-without-conversation'
import { composerOf, hasNoComposer } from '../conversations/pane-composer'
import { terminalCanSend } from '../conversations/terminal-adapter'
import { hostLabel, hostLookOf } from '../host-look'
import { resolveExecutionHostId } from '../nex/resolve-host'
import { workerEndedKind } from '../nex/worker-ended'
import { liveWorkerSummary, rowWorkerSummary } from '../nex/worker-summary'
import { paneDisplayLabelNow } from '../pane-display-label'
import type { TFunction } from '../pane-labels'
import { collectLeaves, findPane } from '../pane-tree'
import { isRefShownNow } from '../shown-hosts'

// What main's menu takes (electron/browser-pick-menu.ts).
const MAX_TARGETS = 30
const MAX_LABEL = 200

/** `conversation`: what the pane shows, as a pane can come to show another one. */
export interface PickTarget { tabId: string; paneId: string; conversation: string; label: string; sameTab: boolean }

/** The whole condition: a conversation, not over, on a host that is shown, in a view that has an input. */
export const takesPicked = (kind: PaneContent['kind'], { view, ended, hostShown }: { view: SessionView; ended: boolean; hostShown: boolean }): boolean =>
  hostShown && !ended && (kind === 'execution' || (kind === 'tmux-session' && view !== 'terminal'))

/** As the worker's light has it (useWorkerAgentProjection): its row, or its absence from a list that is complete. */
function workerEnded(hostId: string, executionId: string): boolean {
  const { byHost } = useExecutionListStore.getState()
  const row = rowWorkerSummary(byHost, hostId, executionId)
  if (!row && byHost[hostId]?.phase === 'ready' && byHost[hostId].complete) return true
  return workerEndedKind(row ?? liveWorkerSummary(useExecutionStore.getState().executions, hostId, executionId)) !== null
}

function conversationIn(tabId: string, { id, content }: Pane): { hostId: string; conversation: string } | null {
  if (content.kind === 'tmux-session') {
    const { hostId, sessionCode, tmuxInstance, terminated } = content
    const view = selectSessionView(tabId, id, sessionBinding(hostId, sessionCode))(useSessionViewStore.getState())
    return takesPicked(content.kind, { view, ended: terminated !== undefined, hostShown: isRefShownNow(hostId) })
      ? { hostId, conversation: [content.kind, hostId, sessionCode, tmuxInstance].join('\0') } : null
  }
  if (content.kind === 'execution') {
    const { executionId } = content
    const hostId = resolveExecutionHostId(content.host)
    return takesPicked(content.kind, { view: 'deck', ended: workerEnded(hostId, executionId), hostShown: isRefShownNow(hostId) })
      ? { hostId, conversation: [content.kind, hostId, executionId].join('\0') } : null
  }
  return null
}

/** The conversation a pane offers now, if it offers one: for a target that was chosen, wherever the list would have it by now. */
export function conversationAt(tabId: string, paneId: string): string | undefined {
  const tab = useTabStore.getState().tabs[tabId]
  const pane = tab && findPane(tab.layout, paneId)
  return pane && conversationIn(tabId, pane)?.conversation
}

/** For a pane of another tab, which is likely not mounted: is it already known that it has no input? One that cannot be told is listed. */
function knownWithoutInput({ id, content }: Pane): boolean {
  if (composerOf(id) !== undefined) return false
  if (hasNoComposer(id)) return true
  if (content.kind !== 'tmux-session') return false
  const { hostId, sessionCode, rebuild } = content
  const live = useAgentStore.getState().agentTypes[compositeKey(hostId, sessionCode)]
  if (knownWithoutConversation(content, live, useNexHostStore.getState().byHost[hostId]?.daemonCapabilities)) return true
  const sessionId = rebuild?.agent?.sessionId
  const held = sessionId ? useConversationStore.getState().byKey[conversationKey(hostId, sessionId)] : undefined
  // while it reconnects, what is held may be from before Claude Code came back
  const capabilities = held?.status === 'live' ? held.doc.capabilities : undefined
  return !!capabilities && !terminalCanSend(capabilities)
}

/** Those of the tab of `fromPaneId` first, then in the order of the tabs. */
export function pickTargets(fromPaneId: string, t: TFunction): PickTarget[] {
  const { tabs, tabOrder } = useTabStore.getState()
  const found = tabOrder.flatMap((tabId) => {
    const panes = tabs[tabId] ? collectLeaves(tabs[tabId].layout) : []
    const sameTab = panes.some((pane) => pane.id === fromPaneId)
    return panes.flatMap((pane) => {
      const shown = conversationIn(tabId, pane)
      // The panes of this tab are mounted: one without an input has no box to type in.
      if (!shown || (sameTab ? composerOf(pane.id) === undefined : knownWithoutInput(pane))) return []
      return [{ tabId, paneId: pane.id, ...shown, label: paneDisplayLabelNow(pane.content, t), sameTab }]
    })
  })
  const twice = (label: string) => found.filter((other) => other.label === label).length > 1
  return [...found.filter((x) => x.sameTab), ...found.filter((x) => !x.sameTab)].slice(0, MAX_TARGETS).map(({ hostId, label, ...target }) => ({
    ...target,
    label: (twice(label) ? `${label} · ${hostLabel(hostId, hostLookOf(hostId))}` : label).slice(0, MAX_LABEL) || target.paneId,
  }))
}
