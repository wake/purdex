import { create } from 'zustand'

export interface QuickOpenTarget {
  hostId: string
  sessionCode: string
  /** Resolved by the entry point when it opened: the active pane may be elsewhere by the time Enter is pressed. */
  sourceWorkspaceId: string
  // 4c adds 'content'
  mode: 'files'
}

interface QuickOpenState {
  target: QuickOpenTarget | null
  open: (target: QuickOpenTarget) => void
  close: () => void
}

export const useQuickOpenStore = create<QuickOpenState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}))

export interface FilesCacheEntry {
  root: string
  files: string[]
  truncated: boolean
}

/** Last listing per host+session: shown at once on the next open while a fresh one loads. */
export const filesCache = new Map<string, FilesCacheEntry>()
export const filesCacheKey = (hostId: string, sessionCode: string) => `${hostId}:${sessionCode}`
