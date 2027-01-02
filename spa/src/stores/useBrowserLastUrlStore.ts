// The last page each browser pane loaded on THIS device. It never lives in the pane's content: content travels with
// Profile Sync, and another Mac's copy of the tab would jump pages with it.
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { isHostId } from '../lib/loopback-url'
import { watchOpenTabs } from '../lib/open-panes'
import { collectLeaves } from '../lib/pane-tree'
import { purdexStorage, STORAGE_KEYS, syncManager } from '../lib/storage'

export interface BrowserLastUrl {
  /** The pane content's url when `url` was loaded: a pane given another url starts there instead. */
  from: string
  url: string
  /** The host pane's host; absent for a general pane. Another host must not open this one's last path. */
  hostId?: string
}

// localStorage holds about 5 MB in all: one huge url must not keep other settings from being written.
const MAX_URL_LENGTH = 8192
const isStorable = (url: unknown): url is string => 
  typeof url === 'string' && url.length <= MAX_URL_LENGTH && /^https?:/i.test(url) && URL.canParse(url)

const toRecord = (from: string, url: string, hostId?: string): BrowserLastUrl =>
  hostId === undefined ? { from, url } : { from, url, hostId }

interface BrowserLastUrlState {
  byPane: Record<string, BrowserLastUrl>
  record: (paneId: string, from: string, url: string, hostId?: string) => void
}

export const useBrowserLastUrlStore = create<BrowserLastUrlState>()(
  persist(
    (set) => ({
      byPane: {},
      record: (paneId, from, url, hostId) =>
        set((s) => {
          const cur = s.byPane[paneId]
          if (!isStorable(from) || !isStorable(url)) {
            if (!cur) return s
            const byPane = { ...s.byPane }
            delete byPane[paneId]
            return { byPane }
          }
          if (cur && cur.from === from && cur.url === url && cur.hostId === hostId) return s
          return { byPane: { ...s.byPane, [paneId]: toRecord(from, url, hostId) } }
        }),
    }),
    {
      name: STORAGE_KEYS.BROWSER_LAST_URL,
      storage: purdexStorage,
      partialize: (s) => ({ byPane: s.byPane }),
      merge: (persisted, current) => {
        const raw = (persisted as { byPane?: unknown } | undefined)?.byPane
        const byPane: Record<string, BrowserLastUrl> = {}
        if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            const r = v as Partial<BrowserLastUrl> | null
            if (r && typeof r === 'object' && isStorable(r.from) && isStorable(r.url)
              // A damaged hostId drops the record: without it, it would read as a general pane's.
              && (r.hostId === undefined || isHostId(r.hostId))) {
              byPane[k] = toRecord(r.from, r.url, r.hostId)
            }
          }
        }
        return { ...current, byPane }
      },
    },
  ),
)

/** Where a pane whose content says `from` should open. */
export function lastUrlFor(paneId: string, from: string, hostId?: string): string {
  const r = useBrowserLastUrlStore.getState().byPane[paneId]
  return r && r.from === from && r.hostId === hostId ? r.url : from
}

// Another window of this client writes the same key: read it again, or the next write here would overwrite it.
syncManager.register(STORAGE_KEYS.BROWSER_LAST_URL, useBrowserLastUrlStore)

let uninstallCleanup: (() => void) | null = null

/** Drop the record of every pane that is no longer an open browser, on screen or in a parked world (`watchOpenTabs`). */
export function installBrowserLastUrlCleanup(): () => void {
  uninstallCleanup?.()
  const unsubscribe = watchOpenTabs((tabs) => {
    const alive = new Set(tabs.flatMap((tab) => collectLeaves(tab.layout))
      .filter((p) => p.content.kind === 'browser').map((p) => p.id))
    const gone = Object.keys(useBrowserLastUrlStore.getState().byPane).filter((key) => !alive.has(key))
    if (gone.length === 0) return
    // Another window may have written since, also for a pane not seen here yet: take only what is gone out of what is stored.
    void useBrowserLastUrlStore.persist.rehydrate()
    useBrowserLastUrlStore.setState((s) => ({ byPane: Object.fromEntries(Object.entries(s.byPane).filter(([key]) => !gone.includes(key))) }))
  })
  const uninstall = () => {
    unsubscribe()
    if (uninstallCleanup === uninstall) uninstallCleanup = null
  }
  uninstallCleanup = uninstall
  return uninstall
}

installBrowserLastUrlCleanup()

// HMR: a hot reload of this module must not leave the old subscription running against the old store.
if (import.meta.hot) {
  import.meta.hot.dispose(() => uninstallCleanup?.())
}
