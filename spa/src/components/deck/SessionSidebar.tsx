// spa/src/components/deck/SessionSidebar.tsx — the right SIDEBAR of a deck / chat pane: a 28 px rail of tab icons and, beside it, a 280 px
// content area for the open tab. Wraps `SessionPanelSplit` (the existing detail panel), which it does not change. The frame and the
// chat column are always drawn, so showing / hiding the sidebar never remounts the chat. Narrow panes dock too (the chat just gets
// narrower); `narrow` is only a flag for the tab's content. State lives in `sidebar-memory`.
import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { ChatText, MagnifyingGlass } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { closePanel, usePanel } from '../../lib/conversations/panel-memory'
import {
  openSidebarTab, readSidebar, rebindSidebar, setSidebarScroll, toggleSidebarTab, collapseSidebar, useSidebar, type SidebarTab,
} from '../../lib/conversations/sidebar-memory'
import { SIDEBAR_CONTENT, useSidebarTabIds } from '../../lib/conversations/sidebar-tabs'
import { CHAT_MIN_W } from './split-layout'
import { useWidth } from './SessionSplit'

const RAIL_W = 28
const CONTENT_W = 280
const ICONS: Record<SidebarTab, typeof ChatText> = { prompts: ChatText, search: MagnifyingGlass }
const LABEL_KEY: Record<SidebarTab, string> = { prompts: 'sidebar.prompts', search: 'room.search.placeholder' }

interface Props {
  paneKey: string
  /** The conversation the sidebar's memory belongs to (`conversationBinding`). */
  binding: string
  hostId: string
  sessionId: string
  children: ReactNode
  /** Test hook: the frame width instead of a measurement. */
  widthOverride?: number
}

export function SessionSidebar({ paneKey, binding, hostId, sessionId, children, widthOverride }: Props) {
  const t = useI18nStore((s) => s.t)
  const hidden = useLayoutStore((s) => s.sessionSidebarHidden)
  const tabs = useSidebarTabIds(hostId)
  const state = useSidebar(paneKey, binding)
  const panelOpen = usePanel(paneKey, binding) !== undefined
  const [width, attach] = useWidth(widthOverride)
  useLayoutEffect(() => { rebindSidebar(paneKey, binding) }, [paneKey, binding])

  const shown = !hidden && tabs.length > 0
  const tab = shown && state.tab && tabs.includes(state.tab) ? state.tab : null
  const open = tab !== null && !panelOpen
  const narrow = width !== null && width - RAIL_W - CONTENT_W < CHAT_MIN_W

  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (open && tab && scroller.current) scroller.current.scrollTop = readSidebar(paneKey, binding).scroll[tab] ?? 0
  }, [open, tab, paneKey, binding])

  const click = (id: SidebarTab) => {
    // The existing panel and the content area never share the pane: opening a tab shuts the panel first.
    if (panelOpen) { closePanel(paneKey); openSidebarTab(paneKey, binding, id) } else toggleSidebarTab(paneKey, binding, id)
  }
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    const el = e.target as HTMLElement | null
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable)) return
    collapseSidebar(paneKey, binding)
  }, [paneKey, binding])

  const Content = tab ? SIDEBAR_CONTENT[tab] : undefined
  return (
    <div ref={attach} data-testid="session-sidebar-frame" className="relative flex h-full min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {open && tab && (
        <aside data-testid="session-sidebar-content" onKeyDown={onKeyDown} style={{ width: CONTENT_W }} className="flex shrink-0 flex-col border-l border-border-subtle bg-surface-primary">
          <div ref={scroller} data-testid="session-sidebar-scroll" key={tab} onScroll={(e) => setSidebarScroll(paneKey, tab, e.currentTarget.scrollTop)} className="min-h-0 flex-1 overflow-y-auto">
            {Content && <Content paneKey={paneKey} binding={binding} hostId={hostId} sessionId={sessionId} narrow={narrow} />}
          </div>
        </aside>
      )}
      {shown && (
        <nav aria-label={t('sidebar.rail')} style={{ width: RAIL_W }} className="flex shrink-0 flex-col items-center gap-1 border-l border-border-subtle py-2">
          {tabs.map((id) => {
            const Icon = ICONS[id]
            const lit = open && tab === id
            return (
              <button key={id} type="button" aria-label={t(LABEL_KEY[id])} title={t(LABEL_KEY[id])} aria-pressed={lit} onClick={() => click(id)}
                className={`flex size-6 cursor-pointer items-center justify-center rounded ${lit ? 'text-accent' : 'text-text-muted hover:text-text-primary'}`}>
                <Icon size={16} />
              </button>
            )
          })}
        </nav>
      )}
    </div>
  )
}
