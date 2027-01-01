// spa/src/hooks/useSendQueueDriver.ts — what keeps a pane's send queue moving: the transcript's user messages (an echo settles a queued one) and
// Claude Code's own queue line from the header (a message the daemon handed over that the line renders is hidden here, so it is not shown twice).
// Called by the PANE (SessionPaneContent), which stays mounted under every view, so it works under the terminal view too, where no input is
// mounted. The input only types and shows; it drives nothing. The queue does not wait for the agent to be idle (K-2: Claude Code queues it).
import { useEffect, useLayoutEffect, useMemo } from 'react'
import { draftKey } from '../lib/conversations/draft-memory'
import { unboundSendPort } from '../lib/conversations/send'
import { setHistorySource } from '../lib/conversations/input-history'
import { sendQueueFor } from '../lib/conversations/send-queue'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import type { ConversationItem, HeaderQueued, Stage, UserItem } from '../lib/conversations/types'

const NO_LINES: readonly HeaderQueued[] = []
const NO_STAGES: Readonly<Record<string, Stage>> = {}

/** What only the pane knows, for judging a message the daemon's ledger lost (send-queue-lost.ts). */
export interface LostContext {
  /** The header's own queue rows, drawn or not. */
  rawRows: readonly HeaderQueued[] | undefined
  queueCut: boolean
  coveredFrom: number
  live: boolean
  linked: boolean
}

/**
 * `sessionId` '' (the conversation is not ready) drives nothing and creates no queue. `headerQueued` is what the deck actually renders of Claude
 * Code's queue (`shownHeaderQueue`: nothing while the conversation is idle), so an entry is hidden only while a line really stands for it.
 */
export function useSendQueueDriver(paneKey: string, hostId: string, sessionId: string, items: readonly ConversationItem[], headerQueued: readonly HeaderQueued[] = NO_LINES, stages: Readonly<Record<string, Stage>> = NO_STAGES, lost?: LostContext): void {
  const key = sessionId ? draftKey(paneKey, hostId, sessionId) : ''
  const queue = key ? sendQueueFor(key, () => unboundSendPort(hostId, sessionId)) : null
  const users = useMemo(() => items.filter((i): i is UserItem => i.type === 'user'), [items])
  // the input's Up / Down history reads the same items (#2666)
  useEffect(() => { if (key) setHistorySource(key, items) }, [key, items])
  // the header is a new object on every frame: depend on what the lines say
  const linesSig = JSON.stringify(headerQueued.filter((q) => q.source === 'user').map((q) => ({ text: q.text, at: q.at })))

  // The effects that drive the queue are layout ones: a `read` message and its item in one batch must not be painted twice.
  // A host that lists conversations.stages.v1 (or one whose stages are already flowing) confirms a message by its id or its `read` stage, never by its text.
  // `unknown` (a reconnect's probe has not answered) is not a `no`: the mode stays as it was until the host says yes or no.
  const stagesSupport = useUnattendedStore((s) => s.byHost[hostId]?.stagesSupport)
  const stagesFlowing = Object.keys(stages).length > 0
  useLayoutEffect(() => {
    if (!queue) return
    if (stagesSupport === 'yes' || stagesFlowing) queue.setStagesMode(true)
    else if (stagesSupport === 'no') queue.setStagesMode(false)
  }, [queue, stagesSupport, stagesFlowing])
  // The daemon's stages (conversations.stages.v1) per client_msg_id: they decide where each message of the queue is; without them the text and time matching is all there is.
  // Reported before the rows and the items: a settle must see the stage of its own batch (`queue_at` corrects a row claimed by guess).
  useLayoutEffect(() => {
    if (!queue) return
    queue.setStages(stages)
    return queue.subscribe(() => queue.setStages(stages))
  }, [queue, stages])
  // Reported on mount and on change, and again whenever the queue itself changes (a message handed over may already be on the line).
  useLayoutEffect(() => {
    if (!queue) return
    const lines = JSON.parse(linesSig) as Array<{ text: string; at: number }>
    queue.setHeaderQueue(lines)
    return queue.subscribe(() => queue.setHeaderQueue(lines))
  }, [queue, linesSig])
  // Reconciled when the transcript changes and whenever the queue itself changes (a send going out may already be echoed).
  useLayoutEffect(() => {
    if (!queue) return
    queue.reconcile(users)
    return queue.subscribe(() => queue.reconcile(users))
  }, [queue, users])
  // Judged last, from this render's items, rows and stages: the stages above may just have lost a message, and `reconcile` settles first.
  const shownSig = JSON.stringify(headerQueued)
  const rawSig = JSON.stringify(lost?.rawRows ?? NO_LINES)
  const { queueCut, coveredFrom, live, linked } = lost ?? {}
  useLayoutEffect(() => {
    if (!queue || live === undefined) return
    queue.setEvidence({ items, stages, shownRows: JSON.parse(shownSig), rawRows: JSON.parse(rawSig), queueCut: queueCut!, coveredFrom: coveredFrom!, live, linked, scope: draftKey('', hostId, sessionId) })
  }, [queue, hostId, sessionId, items, stages, shownSig, rawSig, queueCut, coveredFrom, live, linked])
  useLayoutEffect(() => () => queue?.setEvidence(null), [queue])
}
