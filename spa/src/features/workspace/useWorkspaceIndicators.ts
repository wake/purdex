import { useCallback, useMemo } from 'react'
import { useTabStore } from '../../stores/useTabStore'
import { useAgentStore, type NormalizedEvent } from '../../stores/useAgentStore'
import { isStale } from '../../lib/agent-lights/light-note'
import { useHostStore } from '../../stores/useHostStore'
import { useActiveMemberKeys } from '../../hooks/useActiveMemberKeys'
import type { AgentStatus } from '../../stores/useAgentStore'
import { getWorkspaceTabKeys, aggregateStatus, type ActiveStatus } from './workspace-indicators'

interface WorkspaceIndicators {
  unreadCount: number
  aggregatedStatus: ActiveStatus | undefined
}

export function useWorkspaceIndicators(tabIds: string[]): WorkspaceIndicators {
  const tabs = useTabStore((s) => s.tabs)

  // one key array per tab: the workspace counts TABS with any unread agent pane, not panes (U1-3 plan review #2)
  // a hostless execution pane resolves to the first host: re-resolve when that changes
  const firstHostId = useHostStore((s) => s.hostOrder[0] ?? '')
  const tabKeys = useMemo(
    () => getWorkspaceTabKeys(tabIds, tabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- firstHostId is an input of the resolution inside
    [tabIds, tabs, firstHostId],
  )

  // A team member's unread counts nowhere (member spec R2); the set follows the roster, so this number does too.
  const members = useActiveMemberKeys()
  const unreadCount = useAgentStore(
    useCallback(
      (s: { unread: Record<string, boolean> }) =>
        tabKeys.reduce((n, keys) => n + (keys.some((k) => s.unread[k] && !members.has(k)) ? 1 : 0), 0),
      [tabKeys, members],
    ),
  )

  const aggregatedStatus = useAgentStore(
    useCallback(
      (s: { statuses: Record<string, AgentStatus>; lastEvents: Record<string, NormalizedEvent> }) =>
        aggregateStatus(tabKeys.flatMap((keys) => keys.map((k) => (
          { status: s.statuses[k], stale: isStale(s.statuses[k], s.lastEvents[k]) }
        )))),
      [tabKeys],
    ),
  )

  return { unreadCount, aggregatedStatus }
}
