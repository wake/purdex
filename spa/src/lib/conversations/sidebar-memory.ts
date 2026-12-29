// spa/src/lib/conversations/sidebar-memory.ts — the pane's right SIDEBAR (rail + content): which tab is open, how far each tab is scrolled
// (`scroll.prompts` absent = at the bottom, where the newest is),
// and (P3c / P4b) the lists it has loaded. A tab-hosted view unmounts on a tab switch (CLAUDE.md), so this lives here, keyed by pane.
// Not `panel-memory`: that holds ONE content at a time. Memory only.
import { useSyncExternalStore } from 'react'

export type SidebarTab = 'prompts' | 'search'

export interface SidebarState {
  /** The conversation the scroll / lists belong to (`conversationBinding`). */
  binding: string
  tab: SidebarTab | null
  /** The tab that was open before the search was opened for ⌘F (null = none was); undefined = nothing remembered. */
  prevTab?: SidebarTab | null
  scroll: Partial<Record<SidebarTab, number>>
  /** The loaded batches / cursors of each tab; typed by P3c. */
  lists: Partial<Record<SidebarTab, unknown>>
  /** The "my messages" row last jumped to (its item id). */
  marked?: string
}

const states = new Map<string, SidebarState>()
const listeners = new Map<string, Set<() => void>>()
const DEFAULT: SidebarState = { binding: '', tab: null, scroll: {}, lists: {} }

const emit = (paneId: string) => listeners.get(paneId)?.forEach((fn) => fn())

/** The pane's state for this conversation; a state of another conversation (not rebound yet) is the default. */
export function readSidebar(paneId: string, binding: string): SidebarState {
  const s = states.get(paneId)
  return s && s.binding === binding ? s : DEFAULT
}

function put(paneId: string, binding: string, patch: (s: SidebarState) => SidebarState): void {
  const cur = readSidebar(paneId, binding)
  // fresh maps: DEFAULT's are shared and must never be written to
  const prev = cur === DEFAULT ? { binding, tab: null, scroll: {}, lists: {} } : cur
  const next = patch(prev)
  if (next === prev) return
  states.set(paneId, { ...next, binding })
  emit(paneId)
}

export function openSidebarTab(paneId: string, binding: string, tab: SidebarTab, opts: { remember?: boolean } = {}): void {
  put(paneId, binding, (s) => {
    if (s.tab === tab && !opts.remember) return s
    return { ...s, tab, prevTab: opts.remember ? s.tab : s.prevTab }
  })
}

/** Click on a rail icon: opens it, collapses it when it is the open one. */
export function toggleSidebarTab(paneId: string, binding: string, tab: SidebarTab): void {
  put(paneId, binding, (s) => ({ ...s, tab: s.tab === tab ? null : tab }))
}

export function collapseSidebar(paneId: string, binding: string): void {
  put(paneId, binding, (s) => (s.tab === null ? s : { ...s, tab: null }))
}

/** Back to the tab that was open before `openSidebarTab(…, { remember: true })`; nothing remembered, nothing done. */
export function restoreSidebarTab(paneId: string, binding: string): void {
  put(paneId, binding, (s) => (s.prevTab === undefined ? s : { ...s, tab: s.prevTab, prevTab: undefined }))
}

/** The pane's conversation changed (/clear, relay, rebuild): the open tab stays, what was loaded and scrolled is dropped. */
export function rebindSidebar(paneId: string, binding: string): void {
  const prev = states.get(paneId)
  if (!prev || prev.binding === binding) return
  states.set(paneId, { binding, tab: prev.tab, scroll: {}, lists: {} })
  emit(paneId)
}

/** Scrolling does not notify: nothing draws from it, the next mount reads it. No value = the tab's own starting end. */
export function setSidebarScroll(paneId: string, tab: SidebarTab, scrollTop: number | undefined): void {
  const s = states.get(paneId)
  if (!s) return
  if (scrollTop === undefined) delete s.scroll[tab]
  else s.scroll[tab] = scrollTop
}

/** `binding` is the conversation the list was loaded for: a response that lands after /clear, relay or release must not write into the new one. */
export function setSidebarList(paneId: string, binding: string, tab: SidebarTab, list: unknown): void {
  const s = states.get(paneId)
  if (!s || s.binding !== binding) return
  states.set(paneId, { ...s, lists: { ...s.lists, [tab]: list } })
  emit(paneId)
}

/** `since` is the state's `scroll` when the jump was asked: that object is replaced only by a rebind or a release, so a jump that answers after
 *  the conversation changed writes nothing, not even when the pane is back on the same one (its mark was cleared in between). */
export function setSidebarMarked(paneId: string, since: SidebarState['scroll'], id: string): void {
  const s = states.get(paneId)
  if (!s || s.scroll !== since) return
  states.set(paneId, { ...s, marked: id })
  emit(paneId)
}

export function forgetSidebar(paneId: string): void {
  if (states.delete(paneId)) emit(paneId)
}

function subscribe(paneId: string, fn: () => void): () => void {
  let set = listeners.get(paneId)
  if (!set) { set = new Set(); listeners.set(paneId, set) }
  set.add(fn)
  return () => {
    set.delete(fn)
    if (set.size === 0) listeners.delete(paneId)
  }
}

export function useSidebar(paneId: string, binding: string): SidebarState {
  return useSyncExternalStore((fn) => subscribe(paneId, fn), () => readSidebar(paneId, binding))
}
