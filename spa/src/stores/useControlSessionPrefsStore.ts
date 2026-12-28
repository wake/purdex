import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { purdexStorage, STORAGE_KEYS } from '../lib/storage'

interface ControlSessionPrefsState {
  /** hostId → show that host's control-mode session in session lists; no entry = hidden. */
  shownByHost: Record<string, boolean>
  setShown: (hostId: string, shown: boolean) => void
}

export const useControlSessionPrefsStore = create<ControlSessionPrefsState>()(
  persist(
    (set) => ({
      shownByHost: {},
      setShown: (hostId, shown) => set((s) => ({ shownByHost: { ...s.shownByHost, [hostId]: shown } })),
    }),
    {
      name: STORAGE_KEYS.CONTROL_SESSION_PREFS,
      storage: purdexStorage,
      version: 1,
      partialize: (s) => ({ shownByHost: s.shownByHost }),
    },
  ),
)
