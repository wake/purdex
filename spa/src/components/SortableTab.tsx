import { useSortable } from '@dnd-kit/sortable'
import { X, Lock, WifiSlash } from '@phosphor-icons/react'
import type { Tab } from '../types/tab'
import { useI18nStore } from '../stores/useI18nStore'
import { useTabDisplay } from '../hooks/useTabDisplay'
import { TabIcon } from './TabIcon'
import { HoverTooltip } from './HoverTooltip'
import { shouldShowGlobalUnreadPip } from './tab-icon-helpers'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { HostBadge } from './HostBadge'
import { useTabHostBadge } from '../hooks/useTabHostBadge'
import { hasHostBadge } from '../lib/host-color'
import type { TeamTabMark } from './team/team-display'
import { TeamTabShadow } from './team/TeamTabGroup'
import { useGroupDragHandle } from './team/group-drag'
import { HalfHandoffMark } from './relay/HalfHandoffMark'
import { useFreshHandoffOfTab } from '../hooks/useFreshHandoff'
import { tabQueueOpener } from '../lib/watch/open-queue'

interface Props {
  tab: Tab
  isActive: boolean
  pinned?: boolean
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
  onMiddleClick: (tabId: string) => void
  onContextMenu: (e: React.MouseEvent, tabId: string) => void
  onRename?: (tabId: string) => void
  onHover?: (tabId: string | null) => void
  /** This tab's place in a lead/member team group (normal zone only); undefined outside one. */
  group?: TeamTabMark
  /** The watcher area's row: no lock icon, no close, no context menu, no middle click, no rename. Dragging stays. */
  fixed?: boolean
  /** Not draggable (the task-group view's bar until TG-4c): no sortable shift, nothing to drop. */
  noDrag?: boolean
}

// Composite bg colors (canvas-verified for opaque X button bg)
// Uses CSS vars so they follow the current theme.
const TAB_BG_INACTIVE = 'var(--surface-secondary)'
const TAB_BG_ACTIVE = 'var(--surface-active)'

export function SortableTab({ tab, isActive, pinned, onSelect, onClose, onMiddleClick, onContextMenu, onRename, onHover, group, fixed, noDrag }: Props) {
  // `attributes` is deliberately not spread: sensors are pointer-only, so its aria-roledescription / aria-describedby
  // ("press space to pick up") would be false (#2531). Pinned is a native <button>; the unpinned div sets role=tab + tabIndex=0 itself.
  // A group's lead drags the whole group (TG-1): its own draggable is off, the frame's listeners stand in, and the frame
  // carries the transform. It stays a droppable, so a drop on it still resolves to the group.
  const groupListeners = useGroupDragHandle()
  const isLead = group?.role === 'lead' && groupListeners !== undefined
  const sortable = useSortable({ id: tab.id, disabled: noDrag ? true : isLead ? { draggable: true } : undefined })
  const { setNodeRef, isDragging } = sortable
  const listeners = isLead ? groupListeners : sortable.listeners
  const transform = isLead ? null : sortable.transform
  const transition = isLead ? undefined : sortable.transition

  const style = {
    transform: transform ? `translate3d(${Math.round(transform.x)}px, 0, 0)` : undefined,
    transition,
    zIndex: isDragging ? 10 : undefined,
    opacity: 1,
  }

  const t = useI18nStore((s) => s.t)
  const tabNameTooltipMode = useUISettingsStore((s) => s.tabNameTooltipMode)
  const badgeEnabled = useUISettingsStore((s) => s.hostBadgeTabBarEnabled)
  const badgeLineColor = useUISettingsStore((s) => s.hostBadgeTabBarLineColor)
  const badgeBox = useUISettingsStore((s) => s.hostBadgeTabBarBox)
  const badgeInset = useUISettingsStore((s) => s.hostBadgeTabBarInset)
  const badgeRadius = useUISettingsStore((s) => s.hostBadgeTabBarRadius)
  const hostBadge = useTabHostBadge(tab)
  const freshHandoff = useFreshHandoffOfTab(tab, group?.role === 'lead' ? group.teamKey : undefined)
  const {
    displayTitle: label,
    IconComponent,
    agentStatus,
    isUnread,
    lightNote,
    subagentRefs,
    tabIndicatorStyle,
    isHostOffline,
    isAwaitingApproval,
    background,
    backgroundWaiters,
  } = useTabDisplay(tab)

  // Prevent focus theft when clicking the already-active tab.
  // Must wrap dnd-kit's onPointerDown to avoid overriding it.
  const handlePointerDown = (e: React.PointerEvent) => {
    // Forward to dnd-kit FIRST — dnd-kit checks nativeEvent.defaultPrevented
    // and silently aborts if true, so we must call it before preventDefault.
    const dndHandler = listeners?.onPointerDown as ((e: React.PointerEvent) => void) | undefined
    dndHandler?.(e)
    if (isActive) e.preventDefault()
  }

  // The hourglass is not a control of its own (no button inside a tab, #3806): with one lit for a pool job, Alt+Enter on the tab is its press.
  const openQueue = tabQueueOpener({ backgroundWaiters, tabIndicatorStyle, agentStatus, isAwaitingApproval })
  const queueKey = (e: React.KeyboardEvent) => {
    if (!openQueue || e.key !== 'Enter' || !e.altKey) return false
    e.preventDefault()
    openQueue()
    return true
  }

  const handleMouseEnter = () => onHover?.(tab.id)
  const handleMouseLeave = () => onHover?.(null)
  const handleMouseUp = (e: React.MouseEvent) => {
    if (e.button === 1 && !fixed) { e.preventDefault(); onMiddleClick(tab.id) }
  }
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    if (!fixed) onContextMenu(e, tab.id)
  }
  const handleDoubleClick = () => { if (!fixed) onRename?.(tab.id) }

  const tabBg = isActive ? TAB_BG_ACTIVE : TAB_BG_INACTIVE
  const showTooltip = tabNameTooltipMode === 'top' || tabNameTooltipMode === 'both'

  if (pinned) {
    return (
      <button
        ref={setNodeRef}
        data-tab-id={tab.id}
        style={{ ...style, height: 26, margin: '0 1px', marginTop: 2 }}
        {...listeners}
        onClick={() => onSelect(tab.id)}
        onDoubleClick={handleDoubleClick}
        onPointerDown={handlePointerDown}
        onKeyDown={queueKey}
        aria-keyshortcuts={openQueue ? 'Alt+Enter' : undefined}
        onMouseUp={handleMouseUp}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onContextMenu={handleContextMenu}
        data-active={String(isActive)}
        className={`group relative flex items-center justify-center w-9 flex-shrink-0 rounded-[6px] cursor-pointer transition-colors duration-150 ease-out ${
          isActive
            ? 'text-white bg-surface-active border border-transparent'
            : 'text-text-muted hover:text-text-primary bg-surface-secondary hover:bg-surface-hover border border-transparent'
        }`}
      >
        <TabIcon IconComponent={IconComponent} agentStatus={agentStatus} tabIndicatorStyle={tabIndicatorStyle} isActive={isActive} iconSize={14} subagentRefs={subagentRefs} isUnread={isUnread} awaitingApproval={isAwaitingApproval} lightNote={lightNote} background={background} backgroundWaiters={backgroundWaiters} />
        {tab.locked && !fixed && <Lock size={10} className="absolute bottom-0.5 right-0.5" />}
        {!isActive && isUnread && shouldShowGlobalUnreadPip(tabIndicatorStyle, agentStatus) && (
          <span className="absolute -top-[4px] -right-[4px] w-2 h-2 rounded-full z-20"
            style={{ backgroundColor: '#ef4444' }} />
        )}
        {/* Pinned tabs are icon-only inside a 36px (w-9) box — no room for a badge. */}
        {showTooltip && <HoverTooltip placement="top">{label}</HoverTooltip>}
      </button>
    )
  }

  const showClose = !tab.locked && !fixed

  // A remote member that is still joining / being released / killed: the state goes in the tooltip and the aria name only.
  const seatState = group?.role === 'member' && ['joining', 'releasing', 'killing'].includes(group.seatState) ? group.seatState : null
  // A local seat has no host alias: the state word alone, never "<empty>：加入中".
  const stateWord = seatState ? t(`team.seat_state.${seatState}`) : ''
  const stateSuffix = seatState ? (group!.hostAlias !== '' ? t('team.seat_state_suffix', { alias: group!.hostAlias, state: stateWord }) : stateWord) : null
  const tipText = stateSuffix ? `${label} · ${stateSuffix}` : label

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (queueKey(e)) return
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(tab.id) }
  }

  return (
    <div
      ref={setNodeRef}
      data-tab-id={tab.id}
      style={{ ...style, height: 26, margin: '0 1px', marginTop: 2, flex: '0 1 140px', width: 140, minWidth: 80 }}
      {...listeners}
      role="tab"
      tabIndex={0}
      aria-selected={isActive}
      aria-label={stateSuffix ? tipText : undefined}
      data-seat-state={seatState ?? undefined}
      data-active={String(isActive)}
      onClick={() => onSelect(tab.id)}
      onDoubleClick={handleDoubleClick}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      aria-keyshortcuts={openQueue ? 'Alt+Enter' : undefined}
      onMouseUp={handleMouseUp}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onContextMenu={handleContextMenu}
      className={`group relative flex items-center gap-1.5 pl-2 pr-1 text-xs whitespace-nowrap cursor-pointer transition-colors duration-150 ease-out rounded-[6px] ${
        isActive
          ? 'text-white bg-surface-active border border-transparent'
          : 'text-text-muted hover:text-text-primary bg-surface-secondary hover:bg-surface-hover border border-transparent'
      }`}
    >
      <TabIcon IconComponent={IconComponent} agentStatus={agentStatus} tabIndicatorStyle={tabIndicatorStyle} isActive={isActive} iconSize={14} subagentRefs={subagentRefs} isUnread={isUnread} awaitingApproval={isAwaitingApproval} lightNote={lightNote} background={background} backgroundWaiters={backgroundWaiters} />
      {badgeEnabled && hasHostBadge(hostBadge) && (
        <HostBadge
          colors={hostBadge.colors}
          icon={hostBadge.icon}
          iconWeight={hostBadge.iconWeight}
          box={badgeBox}
          inset={badgeInset}
          radius={badgeRadius}
          lineColor={badgeLineColor}
        />
      )}
      <span className="overflow-hidden flex-1 min-w-0 text-left">{label}</span>
      {showTooltip && <HoverTooltip placement="top">{tipText}</HoverTooltip>}
      <HalfHandoffMark handoff={freshHandoff} variant="icon" />
      {isHostOffline && <WifiSlash size={12} className="text-red-400 flex-shrink-0" />}
      {tab.locked && !fixed && <Lock size={10} className="ml-0.5 flex-shrink-0" />}
      {!isActive && isUnread && shouldShowGlobalUnreadPip(tabIndicatorStyle, agentStatus) && (
        <span className="absolute -top-[4px] -right-[4px] w-2 h-2 rounded-full z-20"
          style={{ backgroundColor: '#b91c1c' }} />
      )}
      {group && <TeamTabShadow mark={group} />}
      {showClose && (
        <span className="absolute right-0 top-0 bottom-0 flex items-center">
          {/* Gradient fade -- always visible */}
          <span className="w-3 self-stretch" style={{ background: `linear-gradient(to right, transparent, ${tabBg})` }} />
          {/* Solid padding after fade (visible when X hidden) */}
          <span className={`self-stretch ${isActive ? 'w-0' : 'w-1.5 group-hover:w-0'}`} style={{ backgroundColor: tabBg }} />
          {/* X button -- real <button> for a11y (no nested interactive elements) */}
          <button
            type="button"
            tabIndex={-1}
            title={t('tab.close')}
            onClick={(e) => { e.stopPropagation(); onClose(tab.id) }}
            className={`self-stretch flex items-center cursor-pointer rounded-r-[6px] border-none p-0 ${
              isActive
                ? 'w-6 opacity-100'
                : 'w-0 overflow-hidden opacity-0 group-hover:w-6 group-hover:overflow-visible group-hover:opacity-100'
            }`}
            style={{ backgroundColor: tabBg }}
          >
            <X size={12} className="mx-auto flex-shrink-0" />
          </button>
        </span>
      )}
    </div>
  )
}
