import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { purdexStorage, STORAGE_KEYS, syncManager } from '../lib/storage'

interface ControlSessionPrefsState {
  /** hostId → show that host's control-mode session in session lists; no entry = hidden. */
  shownByHost: Record<string, boolean>
  setShown: (hostId: string, shown: boolean) => void
}

/** Only boolean switches of whatever was stored: a list must not throw, or show the session, on junk. */
const switches = (raw: unknown): Record<string, boolean> =>
  Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => typeof v === 'boolean'))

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
      merge: (persisted, current) =>
        persisted === undefined ? current : { ...current, shownByHost: switches((persisted as { shownByHost?: unknown } | null)?.shownByHost) },
    },
  ),
)

// Same-device windows only (not Profile Sync): without it the later writer drops the other window's switches.
syncManager.register(STORAGE_KEYS.CONTROL_SESSION_PREFS, useControlSessionPrefsStore)
