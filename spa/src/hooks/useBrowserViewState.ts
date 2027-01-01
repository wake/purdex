import { useState, useEffect } from 'react'

export interface BrowserViewState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  /** Absent from an older App. */
  error?: { code: number; url: string; reason?: string } | null
  /** The last page that loaded successfully, and the content url it was loaded for. Absent from an older App. */
  loaded?: { url: string; from: string } | null
  /** Find in page: which match of how many; null with no search. Absent from an older App. */
  find?: { active: number; matches: number } | null
  /** The pane's download rows. Absent from an older App. */
  downloads?: { id: number; name: string; state: 'active' | 'done' | 'unmarked' | 'failed' }[]
  /** An element pick is under way. Absent from an older App. */
  picking?: boolean
  /** An element pick can start now. Absent from an older App, which refuses without saying so. */
  pickable?: boolean
}

const INITIAL_STATE: BrowserViewState = {
  url: '',
  title: '',
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  pickable: false,
}

/** A null pane has no view: nothing is asked or listened to. */
export function useBrowserViewState(paneId: string | null): BrowserViewState {
  const [state, setState] = useState<BrowserViewState>(INITIAL_STATE)

  useEffect(() => {
    const api = window.electronAPI
    if (paneId === null || !api?.onBrowserViewStateUpdate) return

    const unsubscribe = api.onBrowserViewStateUpdate(
      (id: string, update: BrowserViewState) => {
        if (id === paneId) setState(update)
      },
    )

    // Request current state — catches up if view was created before SPA loaded
    api.requestBrowserViewState?.(paneId)

    return unsubscribe
  }, [paneId])

  return state
}
