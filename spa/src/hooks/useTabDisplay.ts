import { useMemo } from 'react'
import type { Tab } from '../types/tab'
import type { AgentStatus, BackgroundKind, SubagentRef } from '../stores/useAgentStore'
import type { TabIndicatorStyle } from '../stores/useUISettingsStore'
import { useAgentStore } from '../stores/useAgentStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { usePoolStore } from '../lib/pool/store'
import { poolHostAliasOf } from '../lib/pool/use-monitor-hosts'
import { useAlertsStore, alertCountOf } from '../lib/pool/alerts-store'
import { WATCH_GUARDIAN_TAB_ID } from '../lib/watch/ids'
import { useI18nStore } from '../stores/useI18nStore'
import { getPrimaryPane } from '../lib/pane-tree'
import { getPaneIcon, getPaneLabel } from '../lib/pane-labels'
import { stripAgentTitleMarker } from '../lib/agent-title-marker'
import { compositeKey } from '../lib/composite-key'
import { ICON_MAP } from '../components/tab-icon-map'
import type { Session } from '../lib/host-api'
import { useExecutionStore } from '../stores/useExecutionStore'
import { useExecutionListStore } from '../stores/useExecutionListStore'
import { useWorkerSettingsStore } from '../stores/useWorkerSettingsStore'
import { execAgentCode } from '../lib/nex/worker-agent-status'
import { liveWorkerSummary, prefetchedWorkerSummary, rowWorkerSummary, workerTitleOf } from '../lib/nex/worker-summary'
import { useWorkerTitlePrefetchStore } from '../stores/useWorkerTitlePrefetchStore'
import { selectSessionTitleSupported, useNexHostStore } from '../stores/useNexHostStore'
import { workerIcon } from '../lib/worker-icon'
import type { ExecutionSummary } from '../lib/nex/types'
import { useSessionAgentIndicator } from './useSessionAgentIndicator'
import { useTabAgentAggregate } from './useTabAgentAggregate'
import { useTabQueued } from './useTabQueued'
import type { QueuedItem } from '../lib/watch/queued-sessions'
import { tabAgentPanes } from '../lib/agent-lights/tab-aggregate'
import { lightNoteOf, type LightNote } from '../lib/agent-lights/light-note'
import type { TabIconComponent } from './useSessionAgentIndicator'

const EMPTY_SESSIONS: Session[] = []
const EMPTY_REFS: SubagentRef[] = []

export type { TabIconComponent }

export interface TabDisplayData {
  displayTitle: string
  IconComponent: TabIconComponent | undefined
  agentStatus: AgentStatus | undefined
  isUnread: boolean
  /** What the light says beyond its status, from the representative pane. */
  lightNote: LightNote | undefined
  subagentCount: number
  subagentRefs: SubagentRef[]
  tabIndicatorStyle: TabIndicatorStyle
  isHostOffline: boolean
  isTerminated: boolean
  /** A live worker (any execution pane of the tab) with a pending permission request — the tab light shows the hand (TabStatusIndicator). */
  isAwaitingApproval: boolean
  /** The highest background-work kind over the tab's panes (N6): the corner symbol of the agent icon. */
  background: BackgroundKind | undefined
  /** The waiters behind the symbol when it is the queue hourglass (its tooltip is built where it is drawn); else undefined. */
  backgroundWaiters: QueuedItem[] | undefined
}

/**
 * Shared tab display state for InlineTab (activity bar) and SortableTab (top
 * TabBar). Centralises label + agent title resolution, agent-icon fallback,
 * host-offline detection, and agent store reads so both surfaces render
 * identically.
 *
 * The LIGHT fields (status, unread, dots, hand, background) aggregate over every agent pane of the tab (spec N5,
 * U1-3 ruling 6); the icon, title and every other identity field stay the primary pane's.
 */
export function useTabDisplay(tab: Tab): TabDisplayData {
  const t = useI18nStore((s) => s.t)
  const primaryContent = getPrimaryPane(tab.layout).content
  const exec = primaryContent.kind === 'execution' ? primaryContent : undefined
  // A worker tab's light lives under `exec-<id>` (useWorkerAgentProjection,
  // spec §8.1); its host resolves like ExecutionPaneWrapper's (hint, else the first host).
  const execHostId = useHostStore((s) => (exec ? exec.host || s.hostOrder[0] || '' : ''))
  const hostId = primaryContent.kind === 'tmux-session' ? primaryContent.hostId : execHostId
  const sessionCode = primaryContent.kind === 'tmux-session'
    ? primaryContent.sessionCode
    : exec ? execAgentCode(exec.executionId) : undefined
  const ck = sessionCode && hostId ? compositeKey(hostId, sessionCode) : undefined
  const isTerminated = primaryContent.kind === 'tmux-session' && !!primaryContent.terminated

  const sessions = useSessionStore((s) => (hostId ? s.sessions[hostId] : undefined) ?? EMPTY_SESSIONS)
  const workspaces = useWorkspaceStore((s) => s.workspaces)

  // identity (icon) from the primary pane; the light from all panes
  const { agentIcon, tabIndicatorStyle } = useSessionAgentIndicator(hostId, sessionCode, { isTerminated })
  // a hostless execution pane resolves to the first host: re-resolve when that changes (hosts load asynchronously)
  const firstHostId = useHostStore((s) => s.hostOrder[0] ?? '')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- firstHostId is an input of the resolution inside
  const panes = useMemo(() => tabAgentPanes(tab.layout), [tab.layout, firstHostId])
  const queued = useTabQueued(panes) // once per tab: the aggregate takes its keys, the symbol its waiters
  const agg = useTabAgentAggregate(panes, queued.keys)
  const agentStatus = agg.status
  const isUnread = agg.isUnread
  // the dots come from the representative pane
  const subagentRefs = useAgentStore((s) => (agg.repKey ? (s.subagents[agg.repKey] ?? EMPTY_REFS) : EMPTY_REFS))
  const subagentCount = subagentRefs.length
  const repEvent = useAgentStore((s) => (agg.repKey ? s.lastEvents[agg.repKey] : undefined))
  const agentType = useAgentStore((s) => (ck ? s.agentTypes[ck] : undefined))
  const dynamicTabName = useUISettingsStore((s) => s.dynamicTabName)
  const stripMarker = useUISettingsStore((s) => s.stripAgentTitleMarker)

  const isHostOffline = useHostStore((s) => {
    if (!hostId || isTerminated) return false
    const rt = s.runtime[hostId]
    return rt ? rt.status !== 'connected' : false
  })

  // Worker summary (worker-summary.ts). The single source is for STATUS-class data only (state, archived,
  // pending_permission — the hand —, turn_count, stamps, transitions): the host's list row, the one the projection
  // reads too; the live pane state only when the list is truncated and has no row (`hostListTruncated`). The title
  // and icon are not status and may fall back: the row, else the live pane state, else (an archived worker's unopened
  // tab after a reload, #1557) the summary prefetched for it (`readWorkerSummary`'s order). Never extend that fallback
  // order to status (`statusSummary` below).
  const execRow = useExecutionListStore((s): ExecutionSummary | null =>
    exec && hostId ? rowWorkerSummary(s.byHost, hostId, exec.executionId) : null)
  const execLive = useExecutionStore((s): ExecutionSummary | null =>
    exec && hostId && !execRow ? liveWorkerSummary(s.executions, hostId, exec.executionId) : null)
  const execPrefetched = useWorkerTitlePrefetchStore((s): ExecutionSummary | null =>
    exec && hostId && !execRow && !execLive ? prefetchedWorkerSummary(s.byKey, hostId, exec.executionId) : null)
  const titleSummary = execRow ?? execLive ?? execPrefetched
  const titleSupported = useNexHostStore(selectSessionTitleSupported(hostId))
  const workerIconStyle = useWorkerSettingsStore((s) => s.iconStyle)
  const workerCustomIcon = useWorkerSettingsStore((s) => s.customIcon)
  const ccIconVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexIconVariant = useUISettingsStore((s) => s.codexIconVariant)

  const iconName = getPaneIcon(primaryContent)
  const paneIcon = ICON_MAP[iconName]
  const IconComponent = (exec
    ? workerIcon(titleSummary?.provider ?? '', workerIconStyle, { ccVariant: ccIconVariant, codexVariant: codexIconVariant, customIcon: workerCustomIcon })
    : agentIcon ?? paneIcon) as TabIconComponent | undefined

  const sessionLookup = { getByCode: (code: string) => sessions.find((sess) => sess.code === code) }
  const workspaceLookup = { getById: (id: string) => workspaces.find((w) => w.id === id) }
  // A watch-host tab is named by the pool (the label reads it, so subscribe: it follows an alias that changes or arrives).
  usePoolStore(() => (primaryContent.kind === 'watch-host' && primaryContent.poolHostId ? poolHostAliasOf(primaryContent.poolHostId) : undefined))
  // The events tab carries the count of active push-level alerts (「事件 n」, M36): subscribe, so the label follows it.
  useAlertsStore((s) => (primaryContent.kind === 'watch-events' ? alertCountOf(s.byHost) : 0))
  const baseLabel = getPaneLabel(primaryContent, sessionLookup, workspaceLookup, t)
  const session = sessionCode ? sessionLookup.getByCode(sessionCode) : undefined

  const rawPaneTitle = dynamicTabName && !isTerminated && !!agentType ? session?.pane_title : undefined
  const paneTitle = rawPaneTitle && stripMarker ? stripAgentTitleMarker(rawPaneTitle, agentType) : rawPaneTitle
  // Shared with the notification dispatcher's worker title (worker-summary.ts).
  const workerTitle = exec ? workerTitleOf(exec, titleSummary, titleSupported) ?? baseLabel : ''
  // The guardian tab is 守門員 whatever it holds (journal v5 §3.7): while the watcher lives its pane is the watcher's
  // ordinary tmux session, whose name and title would otherwise be the label. By the tab's id, not the pane content.
  const displayTitle = tab.id === WATCH_GUARDIAN_TAB_ID
    ? t('watch.pane.guardian')
    : exec ? workerTitle : paneTitle ? `${paneTitle} - ${baseLabel}` : baseLabel
  // Permission channel PC2 (spec §5.4, user decision 2026-10-08): 「等待核准」 on a tab is the hand on its light
  // (TabStatusIndicator), never label text. Lifecycle-aware: an ended worker or an old daemon never sets it.
  // Over every execution pane of the tab (useTabAgentAggregate), not only the primary one.

  const queuedItems: QueuedItem[] = [...queued.jobs]
  const backgroundWaiters = agg.background === 'queued' && queuedItems.length > 0 ? queuedItems : undefined

  return {
    displayTitle,
    IconComponent,
    agentStatus,
    isUnread,
    lightNote: lightNoteOf(agentStatus, repEvent),
    subagentCount,
    subagentRefs,
    tabIndicatorStyle,
    isHostOffline,
    isTerminated,
    isAwaitingApproval: agg.isAwaitingApproval,
    background: agg.background,
    backgroundWaiters,
  }
}
