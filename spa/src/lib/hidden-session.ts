// The daemon's dedicated tmux control-mode session (`control: true`) is left out of the lists a person picks a session
// from, unless this device switched it on for that host. Lookups by name / code, open tabs and naming checks see it.
import { useCallback } from 'react'
import { useControlSessionPrefsStore } from '../stores/useControlSessionPrefsStore'
import type { Session } from './host-api'

const hidden = (shownByHost: Record<string, boolean>, hostId: string, session: Session): boolean =>
  session.control === true && !shownByHost[hostId]

export function isHiddenSession(hostId: string, session: Session): boolean {
  return hidden(useControlSessionPrefsStore.getState().shownByHost, hostId, session)
}

/** `isHiddenSession`, live: stable until a switch changes. */
export function useIsHiddenSession(): (hostId: string, session: Session) => boolean {
  const shownByHost = useControlSessionPrefsStore((s) => s.shownByHost)
  return useCallback((hostId: string, session: Session) => hidden(shownByHost, hostId, session), [shownByHost])
}
