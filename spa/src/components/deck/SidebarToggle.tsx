// spa/src/components/deck/SidebarToggle.tsx — the status row's switch for the deck / chat right sidebar (device-local, all panes).
import { SidebarSimple } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useSidebarTabIds } from '../../lib/conversations/sidebar-tabs'

export function SidebarToggle({ hostId }: { hostId: string }) {
  const t = useI18nStore((s) => s.t)
  const hidden = useLayoutStore((s) => s.sessionSidebarHidden)
  const toggle = useLayoutStore((s) => s.toggleSessionSidebar)
  if (useSidebarTabIds(hostId).length === 0) return null
  return (
    <button type="button" data-testid="sidebar-toggle" aria-label={t('sidebar.toggle')} title={t('sidebar.toggle')} aria-pressed={!hidden} onClick={toggle}
      className={`flex shrink-0 cursor-pointer items-center ${hidden ? 'text-text-muted hover:text-text-primary' : 'text-accent'}`}>
      <SidebarSimple size={14} />
    </button>
  )
}
