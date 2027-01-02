// spa/src/stores/useSessionViewStore.ts — which view a session pane shows: the terminal, the deck (指揮台) or the chat
// (U3 plan D1). Device-local: it is how THIS device looks at a pane, so it lives here and never in the pane's content
// (pane content travels with Profile Sync). Keyed by tab + pane; the value carries the session the choice was made for,
// so a pane rebound to another session starts at the terminal again. The terminal is the absence of a record.
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { forgetDockDraftsOfPane } from '../lib/conversations/dock-memory'
import { deckPanes, forgetDeckPane, forgetFoldsOfPane } from '../lib/conversations/fold-memory'
import { forgetScrollMemo, forgetScrollMemosWithPrefix } from '../lib/nex/transcript-scroll-memory'
import { watchOpenTabs } from '../lib/open-panes'
import { scanPaneTree } from '../lib/pane-tree'
import { purdexStorage, STORAGE_KEYS, syncManager } from '../lib/storage'

export type SessionView = 'terminal' | 'deck' | 'chat'
export type ConversationView = Exclude<SessionView, 'terminal'>

export interface SessionViewRecord {
  view: ConversationView
  /** What the choice was made for (`sessionBinding`): a pane rebound to another session, or another host's same-named
   *  one, is not the same binding and starts at the terminal again. */
  binding: string
}

const VIEWS: readonly string[] = ['deck', 'chat']

/** The session a pane shows: `${hostId}\0${sessionCode}` (codes repeat across hosts, so the code alone is not it). */
export const sessionBinding = (hostId: string, sessionCode: string): string => `${hostId}\0${sessionCode}`

/** `${tabId}\0${paneId}` — a NUL cannot appear in either id. */
export const viewKey = (tabId: string, paneId: string): string => `${tabId}\0${paneId}`

interface SessionViewState {
  byPane: Record<string, SessionViewRecord>
  setView: (tabId: string, paneId: string, binding: string, view: SessionView) => void
}

export const useSessionViewStore = create<SessionViewState>()(
  persist(
    (set) => ({
      byPane: {},
      setView: (tabId, paneId, binding, view) =>
        set((s) => {
          const key = viewKey(tabId, paneId)
          if (view === 'terminal') {
            if (!(key in s.byPane)) return s
            const byPane = { ...s.byPane }
            delete byPane[key]
            return { byPane }
          }
          const cur = s.byPane[key]
          if (cur && cur.view === view && cur.binding === binding) return s
          return { byPane: { ...s.byPane, [key]: { view, binding } } }
        }),
    }),
    {
      name: STORAGE_KEYS.SESSION_VIEW,
      storage: purdexStorage,
      partialize: (s) => ({ byPane: s.byPane }),
      merge: (persisted, current) => {
        const raw = (persisted as { byPane?: unknown } | undefined)?.byPane
        const byPane: Record<string, SessionViewRecord> = {}
        if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            const r = v as Partial<SessionViewRecord> | null
            if (r && typeof r === 'object' && typeof r.view === 'string' && VIEWS.includes(r.view)
              && typeof r.binding === 'string') {
              byPane[k] = { view: r.view as ConversationView, binding: r.binding }
            }
          }
        }
        return { ...current, byPane }
      },
    },
  ),
)

/** The view of a pane now showing `binding`: the recorded one if it was chosen for this session, else the terminal. */
export function selectSessionView(tabId: string, paneId: string, binding: string) {
  return (s: Pick<SessionViewState, 'byPane'>): SessionView => {
    const r = s.byPane[viewKey(tabId, paneId)]
    return r && r.binding === binding ? r.view : 'terminal'
  }
}

// Another window of this client writes the same key: read it again, or the next write here would overwrite it (lost update).
syncManager.register(STORAGE_KEYS.SESSION_VIEW, useSessionViewStore)

let uninstallCleanup: (() => void) | null = null

/**
 * The cleanup point (D1): drop the record of every pane that is no longer open, on screen or in a parked world
 * (`watchOpenTabs`). Called once below; calling it again replaces the subscription. Returns the uninstall function.
 */
export function installSessionViewCleanup(): () => void {
  uninstallCleanup?.()
  const unsubscribe = watchOpenTabs((tabs) => {
    const keys = new Set<string>()
    const panes = new Set<string>()
    for (const tab of tabs) scanPaneTree(tab.layout, (pane) => { keys.add(viewKey(tab.id, pane.id)); panes.add(pane.id) })
    // What the deck remembered in memory (where it was scrolled, what was unfolded) goes with its pane. Swept from the
    // panes the deck has been shown in, not from the records: a pane switched back to the terminal has no record left.
    for (const paneId of deckPanes()) {
      if (panes.has(paneId)) continue
      forgetScrollMemo(paneId)
      forgetScrollMemosWithPrefix(paneId)
      forgetFoldsOfPane(paneId)
      forgetDockDraftsOfPane(paneId)
      forgetDeckPane(paneId)
    }
    const gone = Object.keys(useSessionViewStore.getState().byPane).filter((key) => !keys.has(key))
    if (gone.length === 0) return
    // Another window may have written since, also for a pane not seen here yet: take only what is gone out of what is stored.
    void useSessionViewStore.persist.rehydrate()
    useSessionViewStore.setState((s) => ({ byPane: Object.fromEntries(Object.entries(s.byPane).filter(([key]) => !gone.includes(key))) }))
  })
  const uninstall = () => {
    unsubscribe()
    if (uninstallCleanup === uninstall) uninstallCleanup = null
  }
  uninstallCleanup = uninstall
  return uninstall
}

installSessionViewCleanup()

// HMR: a hot reload of this module must not leave the old subscription running against the old store.
if (import.meta.hot) {
  import.meta.hot.dispose(() => uninstallCleanup?.())
}
