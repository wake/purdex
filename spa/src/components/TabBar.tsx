import { Fragment, useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type Modifier } from '@dnd-kit/core'
import { SortableContext, horizontalListSortingStrategy } from '@dnd-kit/sortable'
import { Plus, CaretLeft, CaretRight, ArrowLeft } from '@phosphor-icons/react'
import { SortableTab } from './SortableTab'
import { useScrollOverflow } from '../hooks/useScrollOverflow'
import type { Tab } from '../types/tab'
import { useI18nStore } from '../stores/useI18nStore'
import { useTeamUiStore } from '../stores/useTeamUiStore'
import { useTeamDisplay, type TeamTabMark } from './team/team-display'
import { groupSegments } from './team/groupSegments'
import { TeamTabGroupFrame } from './team/TeamTabGroup'
import { teamGroupDragId } from './team/group-drag'
import { dragReorder } from '../lib/team/team-group-drag'
import { blockSortingStrategy } from '../lib/task-groups/block-strategy'

interface Props {
  tabs: Tab[]
  activeTabId: string | null
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onAddTab: () => void
  onReorderTabs: (newOrder: string[]) => void
  onMiddleClick: (tabId: string) => void
  onContextMenu: (e: React.MouseEvent, tabId: string) => void
  onRenameTab?: (tabId: string) => void
  /** When embedded in Electron title bar — no border, no fixed height */
  embedded?: boolean
  /** The watcher area's row: no "+", no lock icon, no menu, no middle click, no close, no team group. Drag-reorder stays. */
  fixed?: boolean
  /** The watcher area's way back (journal v5 §3.7): given, a back button leads the row. */
  onLeave?: () => void
  /**
   * The task-group view's bar (task groups spec §6.2): `tabs` already come in the group's order (lead, seats with all their tabs, plain tabs by rank) and are drawn as they are — no team run (frame, shadow,
   * collapse), nothing hidden, one zone. The tabs are not draggable yet (the group's order is not `tabOrder`; TG-4c). An empty group says so.
   */
  flat?: boolean
  /**
   * With `flat`: how the group's tabs are dragged (TG-4c). `locked` are the tabs that cannot be picked up (a team's lead); a drop of one tab on another is `onDrop(activeId, overId)` — the group's order is written by
   * the caller (lib/task-groups/bar-drag.ts), never `onReorderTabs`. Without it the group's bar is not draggable.
   */
  groupDrag?: { locked: ReadonlySet<string>; onDrop: (activeId: string, overId: string) => void; /** Whether dropping `activeId` on `overId` would write anything: only such tabs are targets while dragging, so a preview is never followed by a snap back. */ canDrop: (activeId: string, overId: string) => boolean; /** The block a tab moves with: the tabs of one team seat share a key, any other tab is its own. */ blockOf: (tabId: string) => string }
}

function TabSeparator({ show }: { show: boolean }) {
  return <div data-testid="tab-separator" className={`w-px h-3.5 flex-shrink-0 transition-opacity duration-150 ease-out ${show ? 'bg-border-default' : 'bg-transparent'}`} />
}

export function TabBar({ tabs, activeTabId, onSelectTab, onCloseTab, onAddTab, onReorderTabs, onMiddleClick, onContextMenu, onRenameTab, embedded, fixed, onLeave, flat, groupDrag }: Props) {
  const t = useI18nStore((s) => s.t)
  // The pinned zone: every pinned tab. In a group's bar (`flat`) the order is the one `groupTabs` gives, so the zone is the pinned tabs that LEAD it (a manual group's / 「未分組」's pinned tabs, a team with a pinned lead);
  // a team whose lead is not pinned has the lead first and its pinned tabs after it, in the one zone, still dressed as pinned.
  const pinnedCount = useMemo(() => {
    if (!flat) return tabs.filter((t) => t.pinned).length
    let n = 0
    while (n < tabs.length && tabs[n].pinned) n += 1
    return n
  }, [tabs, flat])
  const pinnedTabs = useMemo(() => (flat ? tabs.slice(0, pinnedCount) : tabs.filter((t) => t.pinned)), [tabs, flat, pinnedCount])
  const normalTabs = useMemo(() => (flat ? tabs.slice(pinnedCount) : tabs.filter((t) => !t.pinned)), [tabs, flat, pinnedCount])
  const pinnedIds = useMemo(() => pinnedTabs.map((t) => t.id), [pinnedTabs])
  const normalIds = useMemo(() => normalTabs.map((t) => t.id), [normalTabs])
  // Team runs (spec §4.2): the unpinned tabs split into plain tabs and label + lead + visible members. Only the tabs
  // that are drawn are sortable items; the members a collapse hides are still in `normalIds` for the reorder below.
  // The watcher area's row has no team look (journal v5 §3.7): its guardian tab may show a lead's session, yet every
  // tab there is drawn, and dragged, as a plain tab.
  const team = useTeamDisplay()
  const collapsed = useTeamUiStore((s) => s.collapsed)
  const markOf = useCallback((id: string): TeamTabMark | null => (fixed || flat ? null : team?.tabMark(id) ?? null), [fixed, flat, team])
  const segments = useMemo(() => groupSegments(normalTabs, markOf, collapsed), [normalTabs, markOf, collapsed])
  /** Tab id → the run it is drawn in (grouped tabs only). */
  const runOf = useMemo(() => {
    const m = new Map<string, { teamKey: string; role: 'lead' | 'member'; leadTabId: string }>()
    for (const s of segments) {
      if (s.kind !== 'team') continue
      for (const tab of s.tabs) m.set(tab.id, { teamKey: s.mark.teamKey, role: tab === s.tabs[0] ? 'lead' : 'member', leadTabId: s.tabs[0].id })
    }
    return m
  }, [segments])
  /** What the outer SortableContext sorts (TG-1): a plain tab, or a whole group by its frame; members sort inside the frame. */
  const unitIds = useMemo(() => segments.map((s) => (s.kind === 'tab' ? s.tab.id : teamGroupDragId(s.mark.teamKey))), [segments])
  /** Group frame id → its lead tab (a drag or drop on the frame stands for the lead). */
  const leadOfFrame = useMemo(() => {
    const m = new Map<string, string>()
    for (const s of segments) if (s.kind === 'team') m.set(teamGroupDragId(s.mark.teamKey), s.tabs[0].id)
    return m
  }, [segments])
  const [hoveredTabId, setHoveredTabId] = useState<string | null>(null)
  const pinnedZoneRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  // Once when the active tab changes, is first drawn (a team that opens, too), or moves to the other zone: a redraw or a resize never moves what the person scrolled to.
  const activeZone = pinnedTabs.some((tab) => tab.id === activeTabId) ? 'pinned' : segments.some((s) => (s.kind === 'tab' ? [s.tab] : s.tabs).some((tab) => tab.id === activeTabId)) ? 'normal' : null
  useEffect(() => {
    if (!activeZone) return
    const el = [...(barRef.current?.querySelectorAll('[data-tab-id]') ?? [])].find((e) => e.getAttribute('data-tab-id') === activeTabId)
    el?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeTabId, activeZone])
  // After the scroll above: effects run in this order, so a new tab that is scrolled to never shows a right arrow for a moment.
  const { containerRef: normalZoneRef, canScrollLeft, canScrollRight, scrollLeft, scrollRight } = useScrollOverflow(segments)

  // Custom modifier: restrict drag to the zone containing the active item
  const restrictToTabZone: Modifier = useCallback(({ transform, activeNodeRect, active }) => {
    if (!activeNodeRect || !active) return { ...transform, y: 0 }
    const activeId = String(active.id)
    const isPinned = pinnedIds.includes(activeId)
    const zone = isPinned ? pinnedZoneRef.current : normalZoneRef.current
    if (!zone) return { ...transform, y: 0 }
    const zoneRect = zone.getBoundingClientRect()
    const minX = zoneRect.left - activeNodeRect.left
    const maxX = zoneRect.right - activeNodeRect.right
    return { ...transform, x: Math.min(Math.max(transform.x, minX), maxX), y: 0 }
  }, [pinnedIds, normalZoneRef])

  // Which droppables a drag may land on (TG-1). A group is one unit: the frame stands for it, so while it is dragged its
  // own tabs (which travel with it) are no targets, and a plain tab or a group never targets the inside of another group.
  // A member only ever targets the members of its own group (its inner SortableContext: any other id would stop the
  // sortable transforms mid-drag); with the pointer outside the group's frame the target is itself, so it keeps following
  // the pointer and snaps back on release.
  const collisionDetection: CollisionDetection = useCallback((args) => {
    const activeId = String(args.active.id)
    if (flat && groupDrag) {
      // a group's bar: the targets are the tabs the drop would act on (the sidebar's decision decides), nothing else
      const droppableContainers = args.droppableContainers.filter((c) => groupDrag.canDrop(activeId, String(c.id)))
      return droppableContainers.length === 0 ? [] : closestCenter({ ...args, droppableContainers })
    }
    const from = runOf.get(activeId)
    if (from?.role === 'member') {
      const frame = args.droppableRects.get(teamGroupDragId(from.teamKey))
      const centre = args.collisionRect.left + args.collisionRect.width / 2
      if (frame && (centre < frame.left || centre > frame.right)) return [{ id: args.active.id }]
      const members = args.droppableContainers.filter((c) => {
        const hit = runOf.get(String(c.id))
        return hit?.teamKey === from.teamKey && hit.role === 'member'
      })
      return closestCenter({ ...args, droppableContainers: members })
    }
    const droppableContainers = args.droppableContainers.filter((c) => {
      const id = String(c.id)
      return leadOfFrame.has(id) || !runOf.has(id)
    })
    return closestCenter({ ...args, droppableContainers })
  }, [leadOfFrame, runOf, flat, groupDrag])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    if (flat) { groupDrag?.onDrop(String(active.id), String(over.id)); return } // the group's order is not `tabOrder`

    // A group's frame stands for its lead tab.
    const activeId = leadOfFrame.get(String(active.id)) ?? String(active.id)
    const overId = leadOfFrame.get(String(over.id)) ?? String(over.id)

    const inPinned = pinnedIds.includes(activeId)
    const overInPinned = pinnedIds.includes(overId)

    // Only allow same-zone reorder
    if (inPinned !== overInPinned) return

    // A member (spec §4.2) swaps places inside its run only (written to the shared member order; the tab list follows from
    // the lifecycle subscriber). The lead stays first; a drop on the lead or across the run's boundary snaps back.
    const from = runOf.get(activeId)
    if (from?.role === 'member') {
      const to = runOf.get(overId)
      if (!to || from.teamKey !== to.teamKey || to.role !== 'member') return
      const order = team?.panelTeam(from.leadTabId)?.members ?? []
      // The whole member order (unopened members included): the dragged seat takes the target's index, as dnd-kit's arrayMove.
      const ids = order.map((m) => m.sessionId)
      const fromIdx = order.findIndex((m) => m.tabId === activeId)
      const toIdx = order.findIndex((m) => m.tabId === overId)
      if (fromIdx < 0 || toIdx < 0) return
      const [moved] = ids.splice(fromIdx, 1)
      ids.splice(toIdx, 0, moved)
      team?.onReorderMembers(from.teamKey, ids)
      return
    }

    if (inPinned) {
      const zone = [...pinnedIds]
      const oldIdx = zone.indexOf(activeId)
      const newIdx = zone.indexOf(overId)
      zone.splice(oldIdx, 1)
      zone.splice(newIdx, 0, activeId)
      onReorderTabs([...zone, ...normalIds])
      return
    }

    // The lead (the whole run, hidden members included), or a plain tab: a unit moves to where the target unit is; a drop on
    // any tab of a group lands before or after the whole group.
    const next = dragReorder(normalIds, activeId, overId, (id) => {
      const m = markOf(id)
      return m ? { key: m.teamKey, role: m.role } : null
    })
    if (next) onReorderTabs([...pinnedIds, ...next])
  }, [pinnedIds, normalIds, onReorderTabs, runOf, leadOfFrame, team, markOf, flat, groupDrag])

  // A group's bar sorts by blocks (a seat's tabs travel together) and leaves the locked lead out of the sortable items; the other bars sort tab by tab.
  const sortItems = (ids: string[]) => (flat && groupDrag ? ids.filter((id) => !groupDrag.locked.has(id)) : ids)
  const sortStrategy = (ids: string[]) => (flat && groupDrag ? blockSortingStrategy(sortItems(ids).map(groupDrag.blockOf)) : horizontalListSortingStrategy)

  // Next to pinned tabs, which scroll when there is no room: one tab at its narrowest (80 + 2 margin) with its separator, and the "+" (w-7).
  const normalMinWidth = pinnedTabs.length > 0 ? (normalTabs.length > 0 ? 83 : 0) + (fixed ? 0 : 28) : undefined

  // Separator visibility: hide near active or hovered tab
  const shouldShowSeparator = (leftTab: Tab | undefined, rightTab: Tab | undefined) => {
    if (!leftTab || !rightTab) return false
    const hide = [activeTabId, hoveredTabId]
    if (hide.includes(leftTab.id) || hide.includes(rightTab.id)) return false
    return true
  }

  const renderTab = (tab: Tab, group?: TeamTabMark) => (
    <SortableTab
      key={tab.id}
      tab={tab}
      isActive={tab.id === activeTabId}
      group={group}
      pinned={flat && tab.pinned}
      noDrag={flat && (!groupDrag || groupDrag.locked.has(tab.id))}
      onSelect={onSelectTab}
      onClose={onCloseTab}
      onMiddleClick={onMiddleClick}
      onContextMenu={onContextMenu}
      onRename={onRenameTab}
      onHover={setHoveredTabId}
      fixed={fixed}
    />
  )

  return (
    <div ref={barRef} className={`flex items-center px-1 ${embedded ? 'h-full flex-1 min-w-0' : 'flex-shrink-0 bg-surface-secondary border-b border-border-subtle'}`} style={embedded ? undefined : { height: 41 }}>
      {/* The way out of the watcher area, ahead of every tab; the box and colours of the "+" button, hover in a token. */}
      {onLeave && (
        <>
          <button
            type="button"
            data-testid="watch-area-back"
            onClick={onLeave}
            className="flex items-center justify-center w-7 h-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-surface-hover cursor-pointer flex-shrink-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-border-active"
            title={t('watch.area.leave')}
            aria-label={t('watch.area.leave')}
            style={{ marginTop: 2 }}
          >
            <ArrowLeft size={14} />
          </button>
          <div className="w-px h-4 bg-border-default mx-1 flex-shrink-0" />
        </>
      )}
      <DndContext sensors={sensors} collisionDetection={collisionDetection} modifiers={[restrictToTabZone]} onDragEnd={handleDragEnd}>
        {/* Pinned zone */}
        {pinnedTabs.length > 0 && (
          <>
            <SortableContext items={sortItems(pinnedIds)} strategy={sortStrategy(pinnedIds)}>
              {/* pr-1: room for the last tab's unread pip, which the scroller would cut; the divider gives the same 4px back. */}
              <div ref={pinnedZoneRef} className="flex items-center h-full min-w-0 pr-1 overflow-x-auto scrollbar-hide">
                {pinnedTabs.map((tab, i) => (
                  <Fragment key={tab.id}>
                    {i > 0 && <TabSeparator show={shouldShowSeparator(pinnedTabs[i - 1], tab)} />}
                    <SortableTab
                      tab={tab}
                      isActive={tab.id === activeTabId}
                      pinned
                      noDrag={flat && (!groupDrag || groupDrag.locked.has(tab.id))}
                      onSelect={onSelectTab}
                      onClose={onCloseTab}
                      onMiddleClick={onMiddleClick}
                      onContextMenu={onContextMenu}
                      onRename={onRenameTab}
                      onHover={setHoveredTabId}
                      fixed={fixed}
                    />
                  </Fragment>
                ))}
              </div>
            </SortableContext>
            <div className="w-px h-4 bg-border-default mr-1 flex-shrink-0" />
          </>
        )}

        {/* Normal zone: the tabs scroll under their arrows, the "+" stays beside them */}
        <div className="flex items-center flex-1 min-w-0 h-full" style={{ minWidth: normalMinWidth }}>
          {/* scroll-p*: a tab is scrolled to clear of the arrows (2rem), less where a tab (80) with the edges (1 + 5) would not fit between them.
              pr-1 (inside) and -mr-1: room for the last tab's unread pip, as in the pinned zone; the "+" lies over that room. */}
          <div className="relative min-w-0 h-full -mr-1">
            {canScrollLeft && (
              <div data-testid="tab-scroll-left-fade" className="absolute left-0 top-0 bottom-0 z-10 w-16 flex justify-start pointer-events-none">
                <button
                  onClick={scrollLeft}
                  className="w-8 h-full flex items-center justify-center bg-surface-secondary cursor-pointer pointer-events-auto"
                  aria-label={t('nav.scroll_left')}
                >
                  <CaretLeft size={14} className="text-text-secondary" />
                </button>
                <div data-testid="tab-scroll-left-gradient" className="w-8 h-full bg-gradient-to-r from-surface-secondary to-transparent" />
              </div>
            )}
            <div ref={normalZoneRef} className="flex items-center h-full pr-1 overflow-x-auto scrollbar-hide scroll-pl-[min(2rem,50%-42px)] scroll-pr-[min(2rem,50%-38px)]">
              <SortableContext items={sortItems(unitIds)} strategy={sortStrategy(unitIds)}>
                {segments.map((seg, si) => {
                  const prev = segments[si - 1]
                  // Separators before the group / after the group stay in the row but are never drawn next to a group.
                  const sep = si > 0 && <TabSeparator show={seg.kind === 'tab' && prev.kind === 'tab' && shouldShowSeparator(prev.tab, seg.tab)} />
                  if (seg.kind === 'tab') {
                    return <Fragment key={seg.tab.id}>{sep}{renderTab(seg.tab)}</Fragment>
                  }
                  return (
                    <Fragment key={`g-${seg.mark.teamKey}`}>
                      {sep}
                      <TeamTabGroupFrame mark={seg.mark}>
                        {renderTab(seg.tabs[0], markOf(seg.tabs[0].id) ?? undefined)}
                        <SortableContext items={seg.tabs.slice(1).map((t) => t.id)} strategy={horizontalListSortingStrategy}>
                          {seg.tabs.slice(1).map((tab) => renderTab(tab, markOf(tab.id) ?? undefined))}
                        </SortableContext>
                      </TeamTabGroupFrame>
                    </Fragment>
                  )
                })}
              </SortableContext>
              {flat && tabs.length === 0 && (
                <span data-testid="tab-bar-group-empty" className="px-2 text-xs text-text-muted whitespace-nowrap">{t('taskgroups.bar_empty')}</span>
              )}
            </div>
            {canScrollRight && (
              <div data-testid="tab-scroll-right-fade" className="absolute right-0 top-0 bottom-0 z-10 w-16 flex justify-end pointer-events-none">
                <div data-testid="tab-scroll-right-gradient" className="w-8 h-full bg-gradient-to-r from-transparent to-surface-secondary" />
                <button
                  onClick={scrollRight}
                  className="w-8 h-full flex items-center justify-center bg-surface-secondary cursor-pointer pointer-events-auto"
                  aria-label={t('nav.scroll_right')}
                >
                  <CaretRight size={14} className="text-text-secondary" />
                </button>
              </div>
            )}
          </div>
          {segments.length > 0 && <TabSeparator show={(() => {
            const last = segments[segments.length - 1]
            if (last.kind === 'team') return false
            return last.tab.id !== activeTabId && last.tab.id !== hoveredTabId
          })()} />}
          {!fixed && <button
            onClick={onAddTab}
            className="relative z-10 flex items-center justify-center w-7 h-7 rounded-md text-text-secondary hover:text-text-primary hover:bg-white/10 cursor-pointer flex-shrink-0"
            title={t('nav.new_tab')}
            style={{ marginTop: 2 }}
          >
            <Plus size={14} />
          </button>}
        </div>
      </DndContext>
    </div>
  )
}
