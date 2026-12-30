import { useEffect, useRef, useState, useCallback } from 'react'
import { GlobeX } from '@phosphor-icons/react'
import { BrowserToolbar } from './BrowserToolbar'
import { BrowserLoadError } from './BrowserLoadError'
import { useBrowserViewState } from '../hooks/useBrowserViewState'
import { useBrowserViewResize } from '../hooks/useBrowserViewResize'
import { useI18nStore } from '../stores/useI18nStore'
import { useTabStore } from '../stores/useTabStore'
import { useBrowserLastUrlStore, lastUrlFor } from '../stores/useBrowserLastUrlStore'
import { findPane } from '../lib/pane-tree'
import { appLinkDeps } from '../lib/link-open'
import '../lib/browser-cleanup' // a view exists only once a BrowserPane has mounted

interface BrowserPaneProps {
  paneId: string
  url: string
}

// Every electronAPI method is called as `?.method?.(…)`: the App loads the SPA from the dev server, so its
// preload can be older than this code and lack any one of them (#1816) — a missing method is a no-op, never a
// TypeError.
export function BrowserPane({ paneId, url }: BrowserPaneProps) {
  const t = useI18nStore((s) => s.t)
  const contentRef = useRef<HTMLDivElement>(null)
  const initialUrlRef = useRef(url)
  // Where the view opens: the page this device last saw, while the content url is still the one it came from.
  const [opened] = useState(() => ({ from: url, at: lastUrlFor(paneId, url) }))
  // The loadedUrl already dealt with. A record made for another url starts it off: a retained view still shows that page.
  const [initialSeen] = useState(() => {
    const r = useBrowserLastUrlStore.getState().byPane[paneId]
    return r && r.from !== url ? r.url : undefined
  })
  const seenLoadedRef = useRef<string | undefined>(initialSeen)
  const state = useBrowserViewState(paneId)
  // Without openBrowserView no view can ever show here: the pane says so instead of staying empty.
  const canOpen = typeof window.electronAPI?.openBrowserView === 'function'

  // Display URL: prefer live state, fallback to where the view was opened
  const currentUrl = state.url || (url === opened.from ? opened.at : url)

  // Open/close lifecycle — mount/unmount only
  useEffect(() => {
    if (!window.electronAPI) return
    window.electronAPI.openBrowserView?.(opened.at, paneId)
    // The content was swapped while no pane was mounted: main still has the old page, live or in its snapshot.
    if (initialSeen !== undefined) window.electronAPI.navigateBrowserView?.(paneId, opened.from)
    return () => { window.electronAPI?.closeBrowserView?.(paneId) }
  }, [paneId, opened, initialSeen])

  // Navigate on URL change (skip initial mount)
  useEffect(() => {
    if (!window.electronAPI) return
    if (url === initialUrlRef.current) return
    initialUrlRef.current = url
    window.electronAPI.navigateBrowserView?.(paneId, url)
  }, [url, paneId])

  // Only a newly loaded page is recorded: right after `url` changes the view still shows the previous url's page.
  useEffect(() => {
    const loaded = state.loadedUrl
    if (!loaded || loaded === seenLoadedRef.current) return
    seenLoadedRef.current = loaded
    useBrowserLastUrlStore.getState().record(paneId, url, loaded)
  }, [paneId, url, state.loadedUrl])

  // Bounds sync via ResizeObserver — observe content area (below toolbar)
  useBrowserViewResize(paneId, contentRef)

  // Toolbar callbacks
  const handleGoBack = useCallback(() => window.electronAPI?.browserViewGoBack?.(paneId), [paneId])
  const handleGoForward = useCallback(() => window.electronAPI?.browserViewGoForward?.(paneId), [paneId])
  const handleReload = useCallback(() => window.electronAPI?.browserViewReload?.(paneId), [paneId])
  const handleStop = useCallback(() => window.electronAPI?.browserViewStop?.(paneId), [paneId])
  const handleNavigate = useCallback(
    (newUrl: string) => window.electronAPI?.navigateBrowserView?.(paneId, newUrl),
    [paneId],
  )
  const handleOpenExternal = useCallback(() => appLinkDeps.openExternal(currentUrl), [currentUrl])
  const handleCopyUrl = useCallback(() => { navigator.clipboard.writeText(currentUrl) }, [currentUrl])
  const handlePopOut = useCallback(
    () => window.electronAPI?.browserViewOpenMiniWindow?.(currentUrl),
    [currentUrl],
  )
  // Leaves the degraded state the way a New Tab pick enters a pane: the pane's content is replaced, so the
  // tab and any split around it stay as they are.
  const handleBackToNewTab = useCallback(() => {
    const { tabs, setPaneContent } = useTabStore.getState()
    const tabId = Object.keys(tabs).find((id) => findPane(tabs[id].layout, paneId) !== undefined)
    if (tabId) setPaneContent(tabId, paneId, { kind: 'new-tab' })
  }, [paneId])

  if (!canOpen) {
    return (
      <div
        data-browser-pane={paneId}
        className="flex flex-col items-center justify-center h-full w-full p-8 text-center"
      >
        <GlobeX size={48} className="text-zinc-500 mb-4" />
        <p className="text-sm text-zinc-400 mb-3">{t('browser.unsupported')}</p>
        <button
          type="button"
          onClick={handleBackToNewTab}
          className="text-sm text-accent-base hover:underline cursor-pointer"
        >
          {t('browser.unsupported_back')}
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full" data-browser-pane={paneId}>
      <BrowserToolbar
        url={currentUrl}
        canGoBack={state.canGoBack}
        canGoForward={state.canGoForward}
        isLoading={state.isLoading}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onReload={handleReload}
        onStop={handleStop}
        onNavigate={handleNavigate}
        onOpenExternal={handleOpenExternal}
        onCopyUrl={handleCopyUrl}
        onPopOut={handlePopOut}
      />
      {/* Content area: WebContentsView overlays this div */}
      <div ref={contentRef} className="flex-1">
        {/* Main hides the view after a failed load, so this shows through */}
        {state.error && !state.isLoading && <BrowserLoadError error={state.error} onRetry={handleReload} />}
      </div>
    </div>
  )
}
