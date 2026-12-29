// spa/src/components/deck/SessionSidebar.tsx — the right SIDEBAR of a deck / chat pane: a 28 px rail of tab icons and, beside it, a
// content area (280 px, draggable) for the open tab. Wraps `SessionPanelSplit` (the existing detail panel), which it does not change. The frame and the
// chat column are always drawn, so showing / hiding the sidebar never remounts the chat. Narrow panes dock too (the chat just gets
// narrower); `narrow` is only a flag for the tab's content. State lives in `sidebar-memory`.
// In a tab of one pane, the content and the rail are portaled into the slot beside the tab bar (`TabArea`) and the pane keeps a gap of
// their width. React events still bubble to the pane; what relied on the DOM position is done here (spec 2026-12-30 §3).
import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type UIEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChatText, MagnifyingGlass } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { MAX_WIDTH, MIN_WIDTH, useLayoutStore } from '../../stores/useLayoutStore'
import { closePanel, usePanel } from '../../lib/conversations/panel-memory'
import {
  openSidebarTab, readSidebar, rebindSidebar, restoreSidebarTab, setSidebarList, setSidebarScroll, toggleSidebarTab, collapseSidebar, useSidebar, type SidebarTab,
} from '../../lib/conversations/sidebar-memory'
import { findKey, requestFind, useFindState } from '../../lib/conversations/find-memory'
import { normalizeQuery } from '../../lib/nex/transcript-search'
import { SIDEBAR_CONTENT, useSidebarTabIds } from '../../lib/conversations/sidebar-tabs'
import { CHAT_MIN_W, RAIL_W, sidebarWidth } from './split-layout'
import { RegionResize } from '../RegionResize'
import { SidebarSlotContext } from '../sidebar-slot'
import { PaneIdentityContext } from '../../hooks/useActivationFocus'
import { useTabStore } from '../../stores/useTabStore'
import { useDeckTypeStyle } from '../../lib/conversations/deck-type'
import { letGoOfFocusWithin } from '../../lib/let-go-of-focus'
import { useWidth } from './use-width'

const ICONS: Record<SidebarTab, typeof ChatText> = { prompts: ChatText, search: MagnifyingGlass }
const LABEL_KEY: Record<SidebarTab, string> = { prompts: 'sidebar.prompts', search: 'room.search.placeholder' }

interface Props {
  paneKey: string
  /** The conversation the sidebar's memory belongs to (`conversationBinding`). */
  binding: string
  hostId: string
  sessionId: string
  children: ReactNode
  /** The pane is in front of its tab, focused or not: only then may it draw into the slot, which every tab shares. */
  visible: boolean
  /** Beside the chat, not the deck. */
  chat?: boolean
  /** Test hook: the frame width instead of a measurement. */
  widthOverride?: number
}

export function SessionSidebar({ paneKey, binding, hostId, sessionId, children, visible, chat = false, widthOverride }: Props) {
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
  const drag = useSidebarDrag(width)
  const narrow = width !== null && width - RAIL_W - drag.drawn < CHAT_MIN_W
  const rail = useRef<HTMLElement>(null)
  // A split tab keeps its sidebars in their panes: each belongs to one of them, and there may be several.
  const slot = useContext(SidebarSlotContext)
  const tabId = useContext(PaneIdentityContext)?.tabId
  const alone = useTabStore((s) => tabId !== undefined && s.tabs[tabId]?.layout.type === 'leaf')
  const target = alone ? slot : null
  const typeStyle = useDeckTypeStyle()

  // The search tab goes with the ⌘F bar (spec §4.4): the bar opening opens it (not in a pane too narrow for both, nor hidden, nor
  // under the existing panel), the bar
  // closing goes back to what was open before. Only a change counts, not a bar found open on mount.
  const findMemory = findKey(paneKey, sessionId)
  const { open: findOpen, query } = useFindState(findMemory)
  const wasFind = useRef({ key: findMemory, open: findOpen })
  useLayoutEffect(() => {
    const was = wasFind.current
    wasFind.current = { key: findMemory, open: findOpen }
    if (was.key !== findMemory || was.open === findOpen) return
    const cur = readSidebar(paneKey, binding).tab
    if (!findOpen) { if (cur === 'search') restoreSidebarTab(paneKey, binding) }
    // Already on search: opened by its icon, which remembered what was there before.
    else if (cur !== 'search' && !hidden && !panelOpen && !narrow && tabs.includes('search')) openSidebarTab(paneKey, binding, 'search', { remember: true })
  }, [findMemory, findOpen, paneKey, binding, hidden, panelOpen, narrow, tabs])

  // The search list is of the bar's word. A drawn search tab drops it itself (dropping it here would make it ask with the old word);
  // otherwise nobody else does, and the same word typed again would show the old list.
  const wasQuery = useRef({ key: findMemory, query })
  useLayoutEffect(() => {
    const was = wasQuery.current
    wasQuery.current = { key: findMemory, query }
    if (was.key === findMemory && normalizeQuery(was.query) !== normalizeQuery(query) && !(open && tab === 'search')) setSidebarList(paneKey, binding, 'search', undefined)
  }, [findMemory, query, open, tab, paneKey, binding])

  const click = (id: SidebarTab) => {
    const cur = readSidebar(paneKey, binding).tab
    // Opening the search: the tab, and the bar that holds its word (with the focus).
    if (id === 'search' && (panelOpen || cur !== id)) {
      if (panelOpen) closePanel(paneKey)
      if (cur !== id) openSidebarTab(paneKey, binding, id, { remember: true })
      requestFind(findMemory)
      return
    }
    // The existing panel and the content area never share the pane: opening a tab shuts the panel first.
    if (panelOpen) { closePanel(paneKey); openSidebarTab(paneKey, binding, id) } else toggleSidebarTab(paneKey, binding, id)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    const el = e.target as HTMLElement | null
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable)) return
    // The content goes away with the focus in it: hand it to the tab's icon, not to the page.
    if (e.currentTarget.contains(document.activeElement)) rail.current?.querySelector<HTMLElement>(`[data-tab="${tab}"]`)?.focus()
    collapseSidebar(paneKey, binding)
  }

  const Content = tab ? SIDEBAR_CONTENT[tab] : undefined
  const panels = (
    <>
      {open && tab && (
        <SidebarContentArea tab={tab} paneKey={paneKey} binding={binding} drag={drag} onKeyDown={onKeyDown}>
          {Content && <Content paneKey={paneKey} binding={binding} hostId={hostId} sessionId={sessionId} narrow={narrow} chat={chat} />}
        </SidebarContentArea>
      )}
      {shown && (
        <nav ref={rail} aria-label={t('sidebar.rail')} style={{ width: RAIL_W }} className="flex shrink-0 flex-col items-center gap-1 border-l border-border-subtle py-2">
          {tabs.map((id) => {
            const Icon = ICONS[id]
            const lit = open && tab === id
            return (
              <button key={id} data-tab={id} type="button" aria-label={t(LABEL_KEY[id])} title={t(LABEL_KEY[id])} aria-pressed={lit} onClick={() => click(id)}
                className={`flex size-6 cursor-pointer items-center justify-center rounded ${lit ? 'text-accent' : 'text-text-muted hover:text-text-primary'}`}>
                <Icon size={16} />
              </button>
            )
          })}
        </nav>
      )}
    </>
  )
  return (
    <div ref={attach} data-testid="session-sidebar-frame" className="relative flex h-full min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {target ? (
        <>
          <div aria-hidden data-testid="session-sidebar-gap" style={{ width: (open ? drag.drawn : 0) + (shown ? RAIL_W : 0) }} className="shrink-0" />
          {visible && shown && createPortal(<SlotBox style={typeStyle}>{panels}</SlotBox>, target)}
        </>
      ) : panels}
    </div>
  )
}

/** What stands in the slot. Outside the pane's box, so it repeats its type size; leaving, it lets go of focus and selection as TabSlot does. */
function SlotBox({ style, children }: { style: CSSProperties | undefined; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = ref.current!
    return () => letGoOfFocusWithin(box) // still in the document here
  }, [])
  return <div ref={ref} style={style} className="flex h-full bg-surface-primary">{children}</div>
}

/**
 * The content width while it is dragged: a draft, written to the store when the gesture ends and only if it moved (a narrow pane draws
 * less than the stored width, and that must not overwrite it).
 */
function useSidebarDrag(paneW: number | null) {
  const saved = useLayoutStore((s) => s.sessionSidebarWidth)
  const fit = sidebarWidth(saved, paneW)
  const max = sidebarWidth(MAX_WIDTH, paneW)
  const gesture = useRef<{ from: number; to: number } | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  return {
    // the pane may shrink mid-drag
    drawn: draft === null ? fit : Math.min(draft, max),
    onResize: (delta: number) => {
      const g = gesture.current ?? { from: fit, to: fit }
      const base = Math.min(g.to, max)
      const to = Math.max(MIN_WIDTH, Math.min(max, base + delta))
      // Pushed against the limit: only the pane moved it, which is not the person's width.
      if (gesture.current && to === base) return
      gesture.current = { from: g.from, to }
      setDraft(to)
    },
    onResizeEnd: () => {
      const g = gesture.current
      gesture.current = null
      setDraft(null)
      if (g && g.to !== g.from) useLayoutStore.getState().setSessionSidebarWidth(g.to)
    },
    cancel: () => {
      gesture.current = null
      setDraft(null)
    },
  }
}

/** The open tab's box. Its own component, so every mount puts the reader's place back (the search tab's; "my messages" places itself). */
function SidebarContentArea({ tab, paneKey, binding, drag, onKeyDown, children }: {
  tab: SidebarTab
  paneKey: string
  binding: string
  drag: ReturnType<typeof useSidebarDrag>
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void
  children: ReactNode
}) {
  const scroller = useRef<HTMLDivElement>(null)
  // Where the restore landed: a shorter list clamps it, and its own scroll event must not overwrite the remembered place.
  const restored = useRef<number | null>(null)
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || tab !== 'search') return
    box.scrollTop = readSidebar(paneKey, binding).scroll[tab] ?? 0
    restored.current = box.scrollTop
  }, [tab, paneKey, binding])
  const onScroll = (e: UIEvent<HTMLElement>) => {
    const top = e.currentTarget.scrollTop
    if (tab !== 'search' || top === restored.current) return
    restored.current = null
    setSidebarScroll(paneKey, tab, top)
  }
  // Gone mid-drag: RegionResize drops its listeners without ending the gesture, so the draft goes here.
  const cancel = useRef(drag.cancel)
  useEffect(() => () => cancel.current(), [])
  return (
    <aside data-testid="session-sidebar-content" onKeyDown={onKeyDown} style={{ width: drag.drawn }} className="flex shrink-0 bg-surface-primary">
      <RegionResize resizeEdge="left" onResize={drag.onResize} onResizeEnd={drag.onResizeEnd} />
      <div className="flex min-w-0 flex-1 flex-col">
        <div ref={scroller} data-testid="session-sidebar-scroll" key={tab} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
          {children}
        </div>
      </div>
    </aside>
  )
}
