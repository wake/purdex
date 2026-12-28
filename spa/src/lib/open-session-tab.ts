// spa/src/lib/open-session-tab.ts — the two ways a tmux session gets onto the screen, shared by every caller so they
// cannot drift (lead-team plan v3 P9b-1):
//   openSessionTab  — Hosts › Sessions "open" (moved from SessionsSection's `handleOpen`): a NEW tab on the session;
//   activateTabPane — the notification click's existing-tab block (moved from useNotificationDispatcher): show a tab
//                     that already holds the session and move the keyboard to its pane.
//   focusOrOpenSession — the two combined: activate the tab showing the session, else open one.
// The approval dialog's switch to the requester (U22, lib/team/approval-goto.ts) and the host page's control-connection
// section use the combined one.
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { isRefShownNow } from './shown-hosts'
import { findTabAndPaneBySessionCode } from './pane-tree'
import { currentTeamState } from './team/team-state'
import { openTeamSeat } from './team/team-actions'
import type { Session } from './host-api'
import type { PaneContent } from '../types/tab'

/**
 * The pane content that attaches to `session` on `hostId`. Shared by every opener (and by the watcher area's guardian tab).
 * The generation comes from the session payload being opened, never from ambient host state (spec §4.5).
 */
export function tmuxSessionContent(hostId: string, session: Session): Extract<PaneContent, { kind: 'tmux-session' }> {
  return {
    kind: 'tmux-session',
    hostId,
    sessionCode: session.code,
    mode: 'terminal',
    cachedName: session.name,
    tmuxInstance: session.tmux_instance ?? '',
  }
}

/**
 * Open a new tab attached to `session` on `hostId`, insert it into a workspace (the active one, else the first, else
 * Unsorted) and activate it. `tmux-session` is never a singleton (`lib/pane-utils.ts`), so a second call adds a second
 * tab. A host hidden in this workbench opens nothing (plan H2d-2, §0.21 user rules 1 / 5) → `null`.
 */
export function openSessionTab(hostId: string, session: Session, opts?: { quiet?: boolean }): string | null {
  // R11 (team interface): a session that is a MEMBER of a live team opens inside its lead's group (or switches to the tab
  // it already has); a lead and any other session open a new tab as always.
  const hit = currentTeamState().index.bySession.get(`${hostId}\u0000${session.name}`)
  if (hit && hit.role === 'member') {
    const { outcome, tabId } = openTeamSeat(hit.key, hit.seat.session.session_id, opts)
    // Whatever the team answered stands: a stale `session` the host no longer lists ('unlisted') opens no tab to nowhere.
    if (outcome !== 'unknown') return tabId
  }
  return openSessionTabAt(hostId, session)
}

/** Where `openSessionTabAt` puts the tab: this workspace, after this tab (the workspace's end when none). */
export interface TabPlacement {
  workspaceId: string
  afterTabId?: string
}

/** `openSessionTab` without the team redirect: always a NEW tab, optionally at a given place. */
export function openSessionTabAt(hostId: string, session: Session, place?: TabPlacement): string | null {
  if (!isRefShownNow(hostId)) return null
  const tabId = useTabStore.getState().openSingletonTab(tmuxSessionContent(hostId, session))
  useWorkspaceStore.getState().insertTab(tabId, place?.workspaceId, place?.afterTabId)
  // `insertTab` does nothing for a workspace that is gone: a tab no workspace owns is unreachable, so it goes where a tab
  // with no place goes (the active workspace, else the first, else Unsorted).
  if (place !== undefined && useWorkspaceStore.getState().findWorkspaceByTab(tabId) === null) {
    useWorkspaceStore.getState().insertTab(tabId)
  }
  useTabStore.getState().setActiveTab(tabId)
  return tabId
}

/**
 * Show `tabId` and record it as its workspace's active tab — the workspace on screen is not switched (the keyboard
 * shortcuts only move among the tabs the screen already shows; `activateTabPane` is the one that crosses workspaces).
 */
export function activateTab(tabId: string): void {
  useTabStore.getState().setActiveTab(tabId)
  const ws = useWorkspaceStore.getState().findWorkspaceByTab(tabId)
  if (ws && ws.activeTabId !== tabId) useWorkspaceStore.getState().setWorkspaceActiveTab(ws.id, tabId)
}

/** Show `tabId` with `paneId` as the pane that takes the keyboard, and the tab's workspace. */
export function activateTabPane(tabId: string, paneId: string): void {
  // The pane becomes its tab's most recently focused pane (usePaneFocusStore, rule F) and is asked to take focus,
  // both before the tab is shown. A tab already on screen has no activation, so the one-shot request is what
  // moves the keyboard there (#1840 A1) — the user must not type the reply into the pane they were in. A tab
  // being shown serves the request with its activation's focus (useActivationFocus), so it focuses once.
  usePaneFocusStore.getState().requestFocus(tabId, paneId)
  useTabStore.getState().setActiveTab(tabId)
  const ws = useWorkspaceStore.getState().findWorkspaceByTab(tabId)
  // No workspace = nobody has adopted the tab yet (features/workspace/lib/adopt-standalone.ts waits before
  // it believes that). There is no "Home" view to switch to; like a click on the tab (`handleSelectTab`),
  // the workspace on screen stays.
  if (ws) {
    useWorkspaceStore.getState().setActiveWorkspace(ws.id)
    useWorkspaceStore.getState().setWorkspaceActiveTab(ws.id, tabId)
  }
}

export type FocusOutcome = 'activated' | 'opened' | 'none'

/**
 * Activate the tab already showing `session`, else open one and show its workspace; `'none'` when `openSessionTab`
 * opens nothing. The activate path has no hidden-host gate: a caller checks that itself.
 */
export function focusOrOpenSession(hostId: string, session: Session, opts?: { quiet?: boolean }): FocusOutcome {
  // Live panes only (an ended pane's code may be a new session's after a tmux restart), a primary pane preferred.
  const hit = findTabAndPaneBySessionCode(useTabStore.getState().tabs, hostId, session.code)
  if (hit) {
    activateTabPane(hit.tabId, hit.paneId)
    return 'activated'
  }
  const tabId = openSessionTab(hostId, session, opts)
  if (tabId === null) return 'none'
  // As the notification's new-tab branch: `insertTab` with no target always finds or makes a workspace.
  const ws = useWorkspaceStore.getState().findWorkspaceByTab(tabId)
  if (ws) useWorkspaceStore.getState().setActiveWorkspace(ws.id)
  return 'opened'
}
