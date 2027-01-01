// spa/src/stores/useUndoToast.ts — Global undo toast state
import { create } from 'zustand'

/**
 * Toast schema (codex round-1 B4):
 *  - action == null      → render no button (used by create / switch failure paths)
 *  - action != null      → render button; label = actionLabel ?? t('hosts.undo')
 *
 * Renamed semantically from "restore" to "action" — the field can host an undo
 * callback OR a retry callback; existing back-compat callers (delete-host undo)
 * pass a function and stay green.
 *
 * `show(…, { persistent: true })` is a NOTICE, not a toast: a failure the user must act on. It is kept apart
 * (`notice`) — never replaced by a later toast, an Undo offer included, and never timed out — and shown alongside
 * the toast until the user closes it (`dismissNotice`). A later persistent notice replaces an earlier one, unless that one has an action:
 * then the later one waits in `queued` until it is closed, so the offer is not lost.
 */
type Notice = { message: string; action?: () => void; actionLabel?: string }

interface UndoToastState {
  toast: {
    message: string
    action?: () => void
    actionLabel?: string
  } | null
  notice: Notice | null
  /** Notices waiting for the one shown to close. */
  queued: Notice[]
  show: (message: string, action?: () => void, actionLabel?: string, opts?: { persistent?: boolean }) => void
  /** Clears the toast; a notice stays. */
  dismiss: () => void
  /** Clears the notice; the toast stays. */
  dismissNotice: () => void
}

export const useUndoToast = create<UndoToastState>()((set) => ({
  toast: null,
  notice: null,
  queued: [],
  show: (message, action, actionLabel, opts) =>
    set((s) => {
      if (!opts?.persistent) return { toast: { message, action, actionLabel } }
      const line = s.notice ? [s.notice, ...s.queued] : []
      // only the last in line can be without an action: it gives way to the new one
      if (line.length && !line[line.length - 1].action) line.pop()
      const [notice, ...queued] = [...line, { message, action, actionLabel }]
      return { notice, queued }
    }),
  dismiss: () => set({ toast: null }),
  dismissNotice: () => set((s) => ({ notice: s.queued[0] ?? null, queued: s.queued.slice(1) })),
}))
