import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { purdexStorage, STORAGE_KEYS } from '../lib/storage'

interface FileTreePrefsState {
  showHidden: boolean
  setShowHidden: (v: boolean) => void
}

export const useFileTreePrefsStore = create<FileTreePrefsState>()(
  persist(
    (set) => ({
      showHidden: false,
      setShowHidden: (v) => set({ showHidden: v }),
    }),
    {
      name: STORAGE_KEYS.FILE_TREE_PREFS,
      storage: purdexStorage,
      version: 1,
      partialize: (s) => ({ showHidden: s.showHidden }),
    },
  ),
)
