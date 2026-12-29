// spa/src/components/deck/split-layout.ts — the widths beside the chat: the right panel (SessionSplit) and the right sidebar.
import { panelWidth, type PanelKind } from '../../lib/conversations/panel-memory'

/** The chat never gets narrower than this beside a docked panel. */
export const CHAT_MIN_W = 360

/** The sidebar's icon rail. */
export const RAIL_W = 28

/** The sidebar content is never drawn narrower than this for want of room (a smaller saved width stands). */
const SIDEBAR_FLOOR_W = 280

/** The drawn content width: the saved one, shrunk in a narrow pane so the chat keeps CHAT_MIN_W. `paneW` null: not measured yet. */
export function sidebarWidth(saved: number, paneW: number | null): number {
  if (paneW === null) return saved
  return Math.min(saved, Math.max(SIDEBAR_FLOOR_W, paneW - RAIL_W - CHAT_MIN_W))
}

/** Docked iff the chat keeps CHAT_MIN_W next to the panel at this container width. No valid width (null, 0, negative, NaN: not measured yet) never docks, so the chat can never be squeezed under CHAT_MIN_W. */
export function panelDocks(containerPx: number | null, kind?: PanelKind): boolean {
  if (containerPx === null || !Number.isFinite(containerPx) || containerPx <= 0) return false
  return containerPx >= CHAT_MIN_W + panelWidth(containerPx, kind)
}
