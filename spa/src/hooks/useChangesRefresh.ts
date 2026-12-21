// spa/src/hooks/useChangesRefresh.ts — when the changes panel asks the daemon (spec §4.3). Only while the pane is in front
// (`visible`, which is not focus); no polling. One effect looks at all the inputs and decides once, so the last step and the end
// of a turn arriving in one update are one request.
import { useEffect, useRef } from 'react'
import { cancelChanges, changesBusy, refreshChanges } from '../lib/git-review/changes-memory'

export const CHANGES_MIN_GAP_MS = 10_000

interface Args {
  key: string
  hostId: string
  sessionId: string
  /** The pane is in front. */
  visible: boolean
  /** The conversation's turn is running. */
  running: boolean
  /** Changes when a step finishes; compared for equality only. */
  stepsDone: string
}

export function useChangesRefresh({ key, hostId, sessionId, visible, running, stepsDone }: Args): void {
  const prev = useRef<Args | null>(null)
  const last = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null } }

  useEffect(() => {
    const p = prev.current?.key === key ? prev.current : null
    prev.current = { key, hostId, sessionId, visible, running, stepsDone }
    const ask = () => { clear(); last.current = Date.now(); refreshChanges(key, hostId, sessionId) }
    if (!visible) { clear(); cancelChanges(key); return }
    if (!p || !p.visible || (p.running && !running)) { ask(); return }
    if (running && stepsDone !== p.stepsDone && !timer.current) {
      // asking cancels the request in flight, and one may take longer than the gap: a step waits for it, or a slow host would never answer
      const later = (ms: number) => { timer.current = setTimeout(() => (changesBusy(key) ? later(CHANGES_MIN_GAP_MS) : ask()), ms) }
      const wait = last.current + CHANGES_MIN_GAP_MS - Date.now()
      if (wait > 0) later(wait)
      else if (changesBusy(key)) later(CHANGES_MIN_GAP_MS)
      else ask()
    }
  }, [key, hostId, sessionId, visible, running, stepsDone])

  // prev is reset too: a remount (StrictMode's, a key change) is a fresh start that asks again
  useEffect(() => () => { clear(); cancelChanges(key); prev.current = null }, [key])
}
