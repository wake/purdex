import { useCallback, useMemo, useRef, useState } from 'react'
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent, type Modifier } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import type { Workspace } from '../../../types/tab'
import { useI18nStore } from '../../../stores/useI18nStore'
import { WorkspaceIcon } from './WorkspaceIcon'
import { useWorkspaceIndicators } from '../useWorkspaceIndicators'
import type { ActiveStatus } from '../workspace-indicators'
import type { ActivityBarProps } from './activity-bar-props'
import { HoverTooltip } from '../../../components/HoverTooltip'
import { useProfileSwitcherTrigger } from '../../../stores/useProfileSwitcherStore'
import { ProfileIcon, ProfileSwitcher } from './ProfileSwitcher'
import { BottomNav } from './BottomNav'
import { FleetCells } from '../../../components/fleet/FleetCells'
import { FloatingPanel } from '../../../components/FloatingPanel'
import { WorkerList } from '../../../components/executions/WorkerList'

const PILL_COLORS: Record<ActiveStatus, string> = {
  running: '#4ade80',
  waiting: '#facc15',
  error: '#ef4444',
  stale: '#facc15', // drawn as a dashed outline
}

function SortableWorkspaceButton({ workspace: ws, isActive, onSelect, onContextMenu }: {
  workspace: Workspace
  isActive: boolean
  onSelect: (wsId: string) => void
  onContextMenu?: (e: React.MouseEvent, wsId: string) => void
}) {
  // Deliberately NOT spreading dnd-kit's `attributes` (tabIndex=0, role=button, fake keyboard-drag description): sensors are
  // pointer-only, and the inner <button> is already the focusable element (#2531). Mouse drag uses `listeners`.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: ws.id })
  const { unreadCount, aggregatedStatus } = useWorkspaceIndicators(ws.tabs)
  const t = useI18nStore((s) => s.t)
  const showBadge = !isActive && unreadCount > 0
  const statusName = aggregatedStatus && !isActive && t(`agent.light.${aggregatedStatus === 'stale' ? 'timed_out' : aggregatedStatus}`)
  const tooltipExtras = [
    showBadge && `${unreadCount} unread`,
    statusName,
  ].filter(Boolean)
  const tooltipText = tooltipExtras.length > 0 ? `${ws.name} (${tooltipExtras.join(', ')})` : ws.name

  const style = {
    transform: transform ? `translate3d(0, ${Math.round(transform.y)}px, 0)` : undefined,
    transition,
    zIndex: isDragging ? 10 : undefined,
    opacity: isDragging ? 0.8 : 1,
  }

  return (
    <div ref={setNodeRef} style={style} className="relative group" {...listeners}>
      {aggregatedStatus && !isActive && (
        <span
          className={`absolute rounded-full ${aggregatedStatus === 'running' ? 'animate-breathe' : ''}`}
          style={{
            width: '5px',
            height: '5px',
            left: '-1px',
            top: '50%',
            transform: 'translateY(calc(-50% - 1px))',
            ...(aggregatedStatus === 'stale'
              ? { border: `1px dashed ${PILL_COLORS.stale}`, backgroundColor: 'transparent' }
              : { backgroundColor: PILL_COLORS[aggregatedStatus] }),
            boxShadow: '0 0 0 1.5px var(--surface-tertiary)',
          }}
        />
      )}
      <button
        aria-label={[
          ws.name,
          showBadge && `${unreadCount} unread`,
          statusName,
        ].filter(Boolean).join(', ')}
        onClick={() => onSelect(ws.id)}
        onContextMenu={(e) => {
          e.preventDefault()
          onContextMenu?.(e, ws.id)
        }}
        className={`w-[30px] h-[30px] rounded-md flex items-center justify-center text-sm cursor-pointer transition-all ${
          isActive
            ? 'bg-[#8b5cf6]/35 text-text-primary ring-2 ring-purple-400'
            : 'bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary'
        }`}
      >
        <WorkspaceIcon icon={ws.icon} name={ws.name} size={16} weight={ws.iconWeight} />
      </button>
      {showBadge && (
        <span
          data-testid="ws-unread-badge"
          className="absolute -top-[5px] -right-[6px] min-w-[15px] h-[15px] rounded-full flex items-center justify-center text-white text-[9px] font-bold px-[3px] leading-none z-10"
          style={{ backgroundColor: '#dc2626', boxShadow: '0 0 0 2px var(--surface-tertiary)' }}
        >
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      )}
      <HoverTooltip data-testid="ws-tooltip" placement="right">{tooltipText}</HoverTooltip>
    </div>
  )
}

export function ActivityBarNarrow({
  workspaces,
  activeWorkspaceId,
  onSelectWorkspace,
  onSelectHome,
  onAddWorkspace,
  onReorderWorkspaces,
  onContextMenuWorkspace,
  onOpenHosts,
  onOpenSettings,
}: ActivityBarProps) {
  const t = useI18nStore((s) => s.t)
  const wsIds = useMemo(() => workspaces.map((ws) => ws.id), [workspaces])
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))
  const wsZoneRef = useRef<HTMLDivElement>(null)
  const homeRef = useRef<HTMLButtonElement>(null)
  const switcher = useProfileSwitcherTrigger(onSelectHome)
  const workersRef = useRef<HTMLButtonElement>(null)
  const [workersPanelOpen, setWorkersPanelOpen] = useState(false)
  const toggleWorkersPanel = useCallback(() => setWorkersPanelOpen((open) => !open), [])
  const closeWorkersPanel = useCallback(() => setWorkersPanelOpen(false), [])

  const restrictToVertical: Modifier = useCallback(({ transform, activeNodeRect }) => {
    if (!activeNodeRect || !wsZoneRef.current) return { ...transform, x: 0 }
    const zoneRect = wsZoneRef.current.getBoundingClientRect()
    const minY = zoneRect.top - activeNodeRect.top
    const maxY = zoneRect.bottom - activeNodeRect.bottom
    return { ...transform, x: 0, y: Math.min(Math.max(transform.y, minY), maxY) }
  }, [])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIdx = wsIds.indexOf(String(active.id))
    const newIdx = wsIds.indexOf(String(over.id))
    if (oldIdx === -1 || newIdx === -1) return
    const newOrder = [...wsIds]
    newOrder.splice(oldIdx, 1)
    newOrder.splice(newIdx, 0, String(active.id))
    onReorderWorkspaces?.(newOrder)
  }, [wsIds, onReorderWorkspaces])

  const isHomeActive = !activeWorkspaceId
  return (
    <div className="group/narrow-bar relative hidden min-h-0 lg:flex">
      <div className="w-11 flex min-h-0 flex-col items-center bg-surface-tertiary border-r border-border-subtle py-2 px-px gap-2.5 flex-shrink-0 overflow-hidden">
      {/* Home — a plain button: every tab belongs to a workspace (Profile Sync spec §4.3), so it has no tabs
          of its own to count or to light up for. It shows the icon of the profile on screen (the Purdex logo
          unless one was chosen) and has its name as the title. On a device with a local profile it opens the
          profile switcher — a portal, beside the button: this bar is 44 px wide and overflow-hidden. */}
      <div className="relative group">
        <button
          ref={homeRef}
          data-testid="home-button"
          title={switcher.label}
          onClick={switcher.onClick}
          {...switcher.triggerProps}
          className={`w-[30px] h-[30px] rounded-lg flex items-center justify-center cursor-pointer transition-all ${
            isHomeActive
              ? 'ring-2 ring-purple-400'
              : 'hover:bg-surface-tertiary opacity-70 hover:opacity-100'
          }`}
        >
          <ProfileIcon appearance={switcher.current} size={20} logoAlt="Purdex" />
        </button>
        {switcher.enabled && <ProfileSwitcher trigger={homeRef} placement="right-start" />}
      </div>

      {workspaces.length > 0 && <div data-testid="activity-bar-workspace-separator" className="w-5 h-px bg-border-default my-0.5 shrink-0" />}

      {/* Workspaces — sortable */}
      <div
        ref={wsZoneRef}
        data-testid="activity-bar-workspace-scroll"
        className="activity-bar-workspace-scroll min-h-0 w-full flex-1 overflow-x-hidden overflow-y-auto overscroll-contain py-px"
      >
        <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVertical]} onDragEnd={handleDragEnd}>
          <SortableContext items={wsIds} strategy={verticalListSortingStrategy}>
            <div className="flex flex-col items-center gap-2.5">
              {workspaces.map((ws) => (
                <SortableWorkspaceButton
                  key={ws.id}
                  workspace={ws}
                  isActive={activeWorkspaceId === ws.id}
                  onSelect={onSelectWorkspace}
                  onContextMenu={onContextMenuWorkspace}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </div>

      {/* New workspace, Workers, Hosts, Settings. Workers opens the list in a floating panel beside the bar
          (spec §4.6, rule B.3): local state, not the wide bar's workerListOpen, and the bar stays narrow. The panel
          portals to body — this bar is 44 px wide and overflow-hidden. */}
      <BottomNav
        variant="narrow"
        compact={false}
        workersOpen={workersPanelOpen}
        workersRef={workersRef}
        onAddWorkspace={onAddWorkspace}
        onToggleWorkers={toggleWorkersPanel}
        onOpenHosts={onOpenHosts}
        onOpenSettings={onOpenSettings}
      />
      <FleetCells variant="narrow" />
      {workersPanelOpen && (
        <FloatingPanel
          title={t('nav.workers')}
          anchorRef={workersRef}
          placement="right"
          width={320}
          testId="workers-panel"
          onClose={closeWorkersPanel}
        >
          <WorkerList />
        </FloatingPanel>
      )}
      </div>
    </div>
  )
}
