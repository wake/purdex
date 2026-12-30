import { useEffect, useRef, useState, useCallback, type KeyboardEvent } from 'react'
import { GlobeX } from '@phosphor-icons/react'
import { BrowserToolbar } from './BrowserToolbar'
import { BrowserLoadError } from './BrowserLoadError'
import { BrowserFindBar } from './BrowserFindBar'
import { findKey, requestFind } from '../lib/conversations/find-memory'
import { isFindShortcut } from '../lib/find-shortcut'
import { useBrowserViewState } from '../hooks/useBrowserViewState'
import { useBrowserViewResize } from '../hooks/useBrowserViewResize'
import { useI18nStore } from '../stores/useI18nStore'
import { useTabStore } from '../stores/useTabStore'
import { useBrowserLastUrlStore, lastUrlFor } from '../stores/useBrowserLastUrlStore'
import { findPane } from '../lib/pane-tree'
import '../lib/browser-cleanup' // a view exists only once a BrowserPane has mounted

interface BrowserPaneProps {
  paneId: string
  url: string
  isFocusTarget?: boolean
}

// Every electronAPI method is called as `?.method?.(…)`: the App loads the SPA from the dev server, so its
// preload can be older than this code and lack any one of them (#1816) — a missing method is a no-op, never a
// TypeError.
export function BrowserPane({ paneId, url, isFocusTarget = false }: BrowserPaneProps) {
  const t = useI18nStore((s) => s.t)
  const contentRef = useRef<HTMLDivElement>(null)
  const initialUrlRef = useRef(url)
  // Where the view opens: the page this device last saw, while the content url is still the one it came from.
  const [opened] = useState(() => ({ from: url, at: lastUrlFor(paneId, url) }))
  const state = useBrowserViewState(paneId)
  // Without openBrowserView no view can ever show here: the pane says so instead of staying empty.
  const canOpen = typeof window.electronAPI?.openBrowserView === 'function'

  // Display URL: prefer live state, fallback to where the view was opened
  const currentUrl = state.url || (url === opened.from ? opened.at : url)

  // Open/close lifecycle — mount/unmount only
  useEffect(() => {
    if (!window.electronAPI) return
    window.electronAPI.openBrowserView?.(opened.at, paneId, opened.from)
    return () => { window.electronAPI?.closeBrowserView?.(paneId) }
  }, [paneId, opened])

  // Navigate on URL change (skip initial mount)
  useEffect(() => {
    if (!window.electronAPI) return
    if (url === initialUrlRef.current) return
    initialUrlRef.current = url
    window.electronAPI.navigateBrowserView?.(paneId, url, url)
  }, [url, paneId])

  // Right after `url` changes the view still shows the previous url's page.
  const loadedUrl = state.loaded?.from === url ? state.loaded.url : undefined
  useEffect(() => {
    if (loadedUrl) useBrowserLastUrlStore.getState().record(paneId, url, loadedUrl)
  }, [paneId, url, loadedUrl])

  // Bounds sync via ResizeObserver — observe content area (below toolbar)
  useBrowserViewResize(paneId, contentRef)

  // COMPAT(browser-find) revisit:2027-03-31 使用中的 App 都有這三個頁內搜尋的方法之後，拿掉這個判斷
  const canFind = !!(window.electronAPI?.browserViewFind && window.electronAPI.browserViewFindClose
    && window.electronAPI.onBrowserViewFindRequested)
  // Cmd-F inside the page reaches main, which asks here; Cmd-F on the pane's own DOM is caught on the root.
  useEffect(() => {
    if (!canFind) return
    return window.electronAPI?.onBrowserViewFindRequested?.((id) => {
      if (id === paneId) requestFind(findKey(paneId, 'browser'))
    })
  }, [paneId, canFind])
  const handleFindKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!canFind || !isFindShortcut(e.nativeEvent)) return
    e.preventDefault()
    requestFind(findKey(paneId, 'browser'))
  }

  // Toolbar callbacks
  const handleGoBack = useCallback(() => window.electronAPI?.browserViewGoBack?.(paneId), [paneId])
  const handleGoForward = useCallback(() => window.electronAPI?.browserViewGoForward?.(paneId), [paneId])
  const handleReload = useCallback(() => window.electronAPI?.browserViewReload?.(paneId), [paneId])
  const handleStop = useCallback(() => window.electronAPI?.browserViewStop?.(paneId), [paneId])
  const handleNavigate = useCallback(
    (newUrl: string) => window.electronAPI?.navigateBrowserView?.(paneId, newUrl),
    [paneId],
  )
  // Main draws the menu natively: an HTML one would sit under the view.
  const handleMenu = useCallback(
    (at: { x: number; y: number }) => window.electronAPI?.browserViewMenu?.(paneId, at, {
      openExternal: t('browser.open_external'),
      copyUrl: t('browser.copy_url'),
      popOut: t('browser.pop_out'),
      devTools: t('browser.dev_tools'),
    }),
    [paneId, t],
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
    <div className="flex flex-col h-full" data-browser-pane={paneId} onKeyDown={handleFindKey}>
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
        // COMPAT(browser-view-menu) revisit:2027-03-31 使用中的 App 都有 browserViewMenu 之後，改成一律傳 handleMenu
        onMenu={window.electronAPI?.browserViewMenu ? handleMenu : undefined}
      />
      {canFind && <BrowserFindBar paneId={paneId} result={state.find} isFocusTarget={isFocusTarget} />}
      {/* Content area: WebContentsView overlays this div */}
      <div ref={contentRef} className="flex-1">
        {/* Main hides the view after a failed load, so this shows through */}
        {state.error && !state.isLoading && <BrowserLoadError error={state.error} onRetry={handleReload} />}
      </div>
    </div>
  )
}
