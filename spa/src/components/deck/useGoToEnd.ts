// Getting to the end of the conversation, shared by the deck and the chat: the button, the newer-messages row and a send (#4567).
// From a history window the intent is kept in jump-memory until the live window shows, whichever read brings it and whichever view draws it.
import { useCallback, useEffect } from 'react'
import { takeEnd, wantEnd } from '../../lib/conversations/jump-memory'
import { useOnUserSend } from '../../hooks/usePending'

interface GoToEnd {
  paneId: string
  hostId: string
  sessionId: string
  /** The jump-memory key of this pane and session. */
  jumpKey: string
  detached: boolean
  /** The box has turns: an end taken on an empty one would be lost to the first placement. */
  drawn: boolean
  scrollToBottom: () => void
  returnToLive: () => void
  cancelJump: () => void
}

/** Call it AFTER the follow effect: on a remount follow puts the reader's old place back first, then this moves to the end. */
export function useGoToEnd({ paneId, hostId, sessionId, jumpKey, detached, drawn, scrollToBottom, returnToLive, cancelJump }: GoToEnd): () => void {
  useEffect(() => {
    if (!detached && drawn && takeEnd(jumpKey)) scrollToBottom()
  }, [detached, drawn, jumpKey, scrollToBottom])
  const toBottom = useCallback(() => {
    if (!detached) { cancelJump(); scrollToBottom(); return }
    wantEnd(jumpKey)
    returnToLive()
  }, [detached, jumpKey, scrollToBottom, returnToLive, cancelJump])
  // A message sent from a history window would never show in it; in the live one it only outdates a jump still being read, and moves nobody.
  useOnUserSend(paneId, hostId, sessionId, useCallback(() => { if (detached) toBottom(); else cancelJump() }, [detached, toBottom, cancelJump]))
  return toBottom
}
