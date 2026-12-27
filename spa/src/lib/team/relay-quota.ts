// spa/src/lib/team/relay-quota.ts — the App's picture of a host's last first-page unattended read (journal v5 §3.9). A small
// zustand store, never persisted.
//
// Reads: per host, the quota part of its last first unattended page, read through the one shared reader (unattended-reader.ts).
// The unattended panel, the team settings and the task groups' roots all take their rows from here, so a re-read made for any
// of them shows in all.
import { create } from 'zustand'
import type { SessionQuota } from './types'

/**
 * A host's last first-page read: the page's quota part (`quotas` absent = an older daemon; `quotasFailed` = its array was
 * null or malformed), or the code of a read that failed.
 */
export type QuotaRead =
  | { ok: true; quotas?: readonly SessionQuota[]; quotasFailed?: boolean }
  | { ok: false; code: string }

interface RelayQuotaState {
  /**
   * Per host, a counter that moves every time the host is forgotten (removed or re-pointed) or its connection goes away or
   * comes back (`fence`): the connection generation. A read carries the epoch it began in, so the late end of a read made to
   * the OLD daemon, or over the old connection, cannot write.
   */
  epochs: Record<string, number>
  /** Per host, its last read (absent = none since the host was last forgotten or fenced). */
  reads: Record<string, QuotaRead>

  /** A read ended: it replaces the host's last one. Read in an epoch the host has since been forgotten out of: ignored. */
  setRead: (hostId: string, read: QuotaRead, epoch: number) => void
  forgetHost: (hostId: string) => void
  /** The host's connection went away or came back (same daemon): a new generation. Its last read is dropped. */
  fence: (hostId: string) => void
  reset: () => void
}

export const useRelayQuotaStore = create<RelayQuotaState>()((set) => ({
  epochs: {},
  reads: {},

  setRead: (hostId, read, epoch) => set((s) => ((s.epochs[hostId] ?? 0) !== epoch ? s : { reads: { ...s.reads, [hostId]: read } })),

  forgetHost: (hostId) => set((s) => {
    const { [hostId]: _read, ...reads } = s.reads
    return { reads, epochs: { ...s.epochs, [hostId]: (s.epochs[hostId] ?? 0) + 1 } }
  }),

  fence: (hostId) => set((s) => {
    const { [hostId]: _read, ...reads } = s.reads
    return { reads, epochs: { ...s.epochs, [hostId]: (s.epochs[hostId] ?? 0) + 1 } }
  }),

  reset: () => set({ epochs: {}, reads: {} }),
}))

/** Every host the store holds a read for. */
export function quotaHostIds(s: Pick<RelayQuotaState, 'reads'>): Set<string> {
  return new Set(Object.keys(s.reads))
}
