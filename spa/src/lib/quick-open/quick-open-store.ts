import { create } from 'zustand'
import type { ContentResponse } from '../file-open/fs-search'

export interface QuickOpenTarget {
  hostId: string
  sessionCode: string
  /** Resolved by the entry point when it opened: the active pane may be elsewhere by the time Enter is pressed. */
  sourceWorkspaceId: string
  mode: 'files' | 'content'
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

export interface ContentMemory {
  query: string
  caseSensitive: boolean
  /** The answer to `query` + `caseSensitive`; absent until one came back. */
  result?: ContentResponse
}

/** The content search of the last dialog per host+session: a reopen starts from it, and skips the request while it still answers. */
export const contentMemory = new Map<string, ContentMemory>()
