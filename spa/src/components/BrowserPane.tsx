import { useContext, useEffect, useRef, useState, useCallback, type KeyboardEvent } from 'react'
import { GlobeX } from '@phosphor-icons/react'
import { BrowserToolbar } from './BrowserToolbar'
import { BrowserLoadError } from './BrowserLoadError'
import { BrowserFindBar } from './BrowserFindBar'
import { BrowserDownloadRows } from './BrowserDownloadRows'
import { deliverPicked } from '../lib/browser-pick/deliver'
import { findKey, readFind, requestFind } from '../lib/conversations/find-memory'
import { findStep, isFindShortcut } from '../lib/find-shortcut'
import { modalIsUp } from '../lib/modal-up'
import { useBrowserViewState } from '../hooks/useBrowserViewState'
import { useBrowserViewResize } from '../hooks/useBrowserViewResize'
import { PaneIdentityContext, useActivationFocus } from '../hooks/useActivationFocus'
import { isEditable } from './deck/focus-input'
import { useI18nStore } from '../stores/useI18nStore'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { useUndoToast } from '../stores/useUndoToast'
import { canOpenBrowserPane } from '../lib/browser-pane-open'
import { isHostId } from '../lib/loopback-url'
import { backToNewTab } from '../lib/open-browser-tab'
import { useBrowserLastUrlStore, lastUrlFor } from '../stores/useBrowserLastUrlStore'
import '../lib/browser-cleanup' // a view exists only once a BrowserPane has mounted

interface BrowserPaneProps {
  paneId: string
  url: string
  /** A host pane: its localhost is that host's. The parent keys the pane on it, so it never changes in place. */
  hostId?: string
  isActive?: boolean
  isFocusTarget?: boolean
}

// Every electronAPI method is called as `?.method?.(…)`: the App loads the SPA from the dev server, so its
// preload can be older than this code and lack any one of them (#1816) — a missing method is a no-op, never a
// TypeError.
export function BrowserPane({ paneId, url, hostId, isActive = true, isFocusTarget = false }: BrowserPaneProps) {
  const t = useI18nStore((s) => s.t)
  const hasNotice = useUndoToast((s) => s.notice !== null)
  const contentRef = useRef<HTMLDivElement>(null)
  const initialUrlRef = useRef(url)
  // Where the view opens: the page this device last saw, while the content url is still the one it came from.
  const [opened] = useState(() => ({ from: url, at: lastUrlFor(paneId, url, hostId) }))
  // When no view can ever show here the pane says so instead of staying empty.
  const badHost = hostId !== undefined && !isHostId(hostId)
  const canOpen = canOpenBrowserPane(hostId)

  // Open/close lifecycle — mount/unmount only
  useEffect(() => {
    if (!window.electronAPI || !canOpen) return
    if (hostId === undefined) window.electronAPI.openBrowserView?.(opened.at, paneId, opened.from)
    else window.electronAPI.openHostBrowserView?.(opened.at, paneId, opened.from, hostId)
    return () => { window.electronAPI?.closeBrowserView?.(paneId) }
  }, [paneId, opened, hostId, canOpen])

  // After the open: main focuses only a view it already holds as active. In a frame, so that StrictMode's remount asks again.
  useActivationFocus(isActive, isFocusTarget, (cause) => {
    // COMPAT(browser-focus) revisit:2027-04-30 使用中的 App 都有這個方法之後，拿掉這個判斷
    if (!window.electronAPI?.browserViewFocus || !canOpen || !currentUrl) return
    if (readFind(findKey(paneId, 'browser')).open) return
    if (modalIsUp()) return
    if (cause !== 'request' && isEditable(document.activeElement)) return
    void window.electronAPI.browserViewFocus(paneId, true)
  }, { raf: true })

  // A tab that is kept alive closes no view when it is left, and the page would keep the keyboard.
  useEffect(() => {
    if (isActive) return () => { void window.electronAPI?.browserViewFocus?.(paneId, false) }
  }, [paneId, isActive])

  // PaneLayoutRenderer records the pane used last from the App's own HTML, which hears nothing of a click in the page.
  const tabId = useContext(PaneIdentityContext)?.tabId
  useEffect(() => {
    if (tabId === undefined) return
    // COMPAT(browser-focused-event) revisit:2027-04-30 使用中的 App 都會送這個事件之後，拿掉方法後面的 ?.
    return window.electronAPI?.onBrowserViewFocused?.((id) => { if (id === paneId) usePaneFocusStore.getState().touch(tabId, paneId) })
  }, [tabId, paneId])

  // Asks main for the current state, so it has to come after the open: asked first, a pane that changed host would be
  // answered with the old host's view and record its page under the new one. A pane that opens nothing does not ask.
  const state = useBrowserViewState(canOpen ? paneId : null)

  // Display URL: prefer live state, fallback to where the view was opened
  const currentUrl = state.url || (url === opened.from ? opened.at : url)

  // Navigate on URL change (skip initial mount)
  useEffect(() => {
    // A pane that cannot be opened must not be navigated either: a view left under this id is another pane content's.
    if (!window.electronAPI || !canOpen) return
    if (url === initialUrlRef.current) return
    initialUrlRef.current = url
    window.electronAPI.navigateBrowserView?.(paneId, url, url)
  }, [url, paneId, canOpen])

  // Right after `url` changes the view still shows the previous url's page.
  const loadedUrl = state.loaded?.from === url ? state.loaded.url : undefined
  useEffect(() => {
    if (loadedUrl) useBrowserLastUrlStore.getState().record(paneId, url, loadedUrl, hostId)
  }, [paneId, url, loadedUrl, hostId])

  // Bounds sync via ResizeObserver — observe content area (below toolbar)
  // COMPAT(browser-focus) revisit:2027-04-30 沒有這個方法的 App 收不回鍵盤，藏起網頁後字會打進看不見的地方；都有之後只留 isActive
  useBrowserViewResize(paneId, contentRef, isActive || !window.electronAPI?.browserViewFocus)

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

  // COMPAT(browser-pick) revisit:2027-04-30 使用中的 App 都有這三個方法之後，拿掉這個判斷
  const canPick = !!(window.electronAPI?.browserViewPick && window.electronAPI.onBrowserViewPicked
    && window.electronAPI.browserViewPickTarget)
  const pick = useCallback((on: boolean) => { void window.electronAPI?.browserViewPick?.(paneId, on) }, [paneId])
  useEffect(() => {
    if (!canPick || !isActive) return // a result that comes after the tab was left is not wanted any more
    return window.electronAPI?.onBrowserViewPicked?.((id, picked) => { if (id === paneId) void deliverPicked(id, picked, t) })
  }, [paneId, canPick, isActive, t])
  // A tab that is kept alive does not unmount when it is left.
  useEffect(() => { if (canPick && !isActive) pick(false) }, [canPick, isActive, pick])

  // Esc inside the page is main's. On the way down: the find bar keeps an Esc to itself.
  const handlePickEsc = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || !state.picking || e.nativeEvent.isComposing) return
    e.stopPropagation()
    e.preventDefault() // a search input empties itself on Esc
    pick(false)
  }
  const handleFindKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!canFind) return
    // Inside the page it is main's (electron/browser-find.ts).
    const step = findStep(e.nativeEvent)
    const { open, query } = readFind(findKey(paneId, 'browser'))
    if (step && open) {
      e.preventDefault()
      if (query) window.electronAPI?.browserViewFind?.(paneId, query, step === 1)
      return
    }
    if (!isFindShortcut(e.nativeEvent)) return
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
  const handleFocusUrl = useCallback(() => { void window.electronAPI?.browserViewFocus?.(paneId, false) }, [paneId])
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

  if (!canOpen) {
    return (
      <div
        data-browser-pane={paneId}
        className="flex flex-col items-center justify-center h-full w-full p-8 text-center"
      >
        <GlobeX size={48} className="text-zinc-500 mb-4" />
        <p className="text-sm text-zinc-400 mb-3">{t(badHost ? 'browser.error.host_missing' : 'browser.unsupported')}</p>
        <button
          type="button"
          onClick={() => backToNewTab(paneId)}
          className="text-sm text-accent-base hover:underline cursor-pointer"
        >
          {t('browser.unsupported_back')}
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full" data-browser-pane={paneId} onKeyDownCapture={handlePickEsc} onKeyDown={handleFindKey}>
      <BrowserToolbar
        paneId={paneId}
        url={currentUrl}
        hostId={hostId}
        canGoBack={state.canGoBack}
        canGoForward={state.canGoForward}
        isLoading={state.isLoading}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onReload={handleReload}
        onStop={handleStop}
        onNavigate={handleNavigate}
        onFocusUrl={handleFocusUrl}
        picking={state.picking}
        onPick={canPick ? () => pick(!state.picking) : undefined}
        pickDisabled={!state.picking && state.pickable === false}
        // COMPAT(browser-view-menu) revisit:2027-03-31 使用中的 App 都有 browserViewMenu 之後，改成一律傳 handleMenu
        onMenu={window.electronAPI?.browserViewMenu ? handleMenu : undefined}
      />
      {canFind && <BrowserFindBar paneId={paneId} result={state.find} isFocusTarget={isFocusTarget} />}
      <BrowserDownloadRows paneId={paneId} rows={state.downloads ?? []} />
      {/* Content area: WebContentsView overlays this div. Never 0 high: the view would keep its last size (useBrowserViewResize) */}
      <div ref={contentRef} className="min-h-px flex-1">
        {/* Main hides the view after a failed load, so this shows through */}
        {state.error && !state.isLoading && <BrowserLoadError error={state.error} hostId={hostId} onRetry={handleReload} />}
      </div>
      {/* The view would cover the window's notice (GlobalUndoToast) */}
      {hasNotice && <div data-testid="browser-notice-room" className="h-[var(--notice-room,5rem)] shrink-0" />}
    </div>
  )
}
