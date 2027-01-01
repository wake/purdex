// spa/src/components/deck/ChatView.tsx — the chat (聊天, U3 spec §5, plan D9–D11): the same conversation as the deck with less
// detail. Bubbles, ONE row per chain of work (click → the right panel shows that chain), a file chip, peer messages as one
// line, a header whose second line is what the agent is doing now. Everything arrives as props; nothing here finds the deck,
// reads a store or switches to the terminal by itself. Open panel and scroll live in modules keyed by the pane (tab-hosted).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react'
import { useI18nStore } from '../../stores/useI18nStore'
import { buildChat, type ChatEntry } from '../../lib/conversations/chat-model'
import { usePaneFoldStore } from '../../lib/conversations/fold-memory'
import { chatScrollKey, conversationBinding, openPanel } from '../../lib/conversations/panel-memory'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'
import { SCROLL_ANCHOR_CLASS } from '../../lib/nex/transcript-scroll-memory'
import { useTranscriptScroll } from '../../hooks/useTranscriptScroll'
import { useOlderTurns } from '../../hooks/useOlderTurns'
import { FoldContext } from '../room/fold-context'
import { AgentBubble, UserBubble } from './ChatBubbles'
import { ConversationHostContext } from './conversation-host'
import { PeerLine } from './ChatPeerLine'
import { ChatHeader } from './ChatHeader'
import { useJumpTarget } from './useJumpTarget'
import { lastJumpSeq } from '../../lib/conversations/jump-memory'
import { FindBar } from './FindBar'
import { focusSessionInput } from './focus-input'
import { closeFind, findKey, useFindState } from '../../lib/conversations/find-memory'
import { chatUnits } from '../../lib/conversations/find-units'
import type { SearchUnit } from '../../lib/nex/transcript-search'
import { ChatWorkRow, FileChip } from './ChatWorkRow'
import { SessionPanelSplit } from './SessionPanelSplit'
import { SessionSidebar } from './SessionSidebar'
import { SystemRow } from './ThinkingSystem'
import { StatusOverlay } from './StatusOverlay'
import { ToBottomButton } from './ToBottomButton'
import { NewerBelowRow } from './NewerBelowRow'
import { DoneTurnLine, LiveTurnLine } from './TurnLines'
import { liveLine } from '../../lib/conversations/turn-line'
import { PendingTail } from './PendingTail'
import { queuedSignature, shownHeaderQueue, useOnUserSend, usePendingEntries } from '../../hooks/usePending'
import type { Capabilities, HeaderBackground, HeaderQueued } from '../../lib/conversations/types'
import { UnreadableState, type UnreadableReason } from './UnreadableState'

export interface ChatViewProps {
  /** The pane's key: the panel, fold and scroll memories hang on it. */
  paneKey: string
  /** Which conversation this is (the panel and the scroll memory belong to it; /clear, relay and rebuild change `sessionId`). */
  hostId: string
  sessionId: string | null
  title: string
  /** Header status: running | waiting | idle | error | ended | unknown. */
  status: string
  /** Claude Code's own queue from the header (B-read); only drawn while the status is running / waiting. */
  queued?: readonly HeaderQueued[]
  /** The background work Claude Code still runs, from the header: said on the live line and on the last turn's closing line. */
  background?: HeaderBackground
  turns: PanelTurn[]
  /** Why the conversation cannot be read (D11); absent when it can. An empty conversation says 「還沒有內容」 by itself. */
  unreadable?: UnreadableReason
  /** The first page has not been read yet: the empty body says loading, not 「還沒有內容」. */
  pending?: boolean
  onRetry?: () => void
  /** Absent for a worker (no terminal view). */
  onSwitchToTerminal?: () => void
  /** Older turns exist on the daemon (absent: the caller does not page). */
  hasMoreBefore?: boolean
  /** An older page is being read. */
  paging?: boolean
  /** Read the next older page (the caller owns the store). */
  onLoadOlder?: () => void
  /** Changes when `turns` is another window of the conversation (a jump, a replacing snapshot), not older turns added. */
  generation?: number
  /** The turns are a window the conversation was jumped to, not its live end: the jump-to-latest button shows even at the bottom. */
  detached?: boolean
  /** Drop a jump still being read; the button calls it when the window is the live one. */
  onCancelJump?: () => void
  /** Fetch the live window again (the caller owns the store); the button asks for it while detached. */
  onReturnToLive?: () => Promise<boolean>
  /** The input below the stream (SessionInput), supplied by the caller. */
  input?: ReactNode
  /** False for a pane that is not in front (REQUIRED: Esc closes only the focused pane's panel). */
  active: boolean
  /** The pane is in front of its tab, focused or not (REQUIRED: the changes panel asks only then). */
  visible: boolean
  /** The conversation's live capabilities, for the changes panel's send button (absent: it cannot send). */
  capabilities?: Capabilities
}

function Entry({ entry, paneKey, binding }: { entry: ChatEntry; paneKey: string; binding: string }) {
  switch (entry.kind) {
    case 'user': return <UserBubble item={entry.item} midTurn={entry.midTurn} />
    case 'peer': return <PeerLine items={entry.items} />
    case 'agent': return <AgentBubble item={entry.item} />
    case 'system': return <SystemRow item={entry.item} />
    case 'work':
      return <ChatWorkRow run={entry.run} onOpen={() => openPanel(paneKey, binding, { kind: 'chain', turnId: entry.turnId, firstStepId: entry.run.stepIds[0] })} />
    case 'files':
      return <FileChip files={entry.files} added={entry.added} removed={entry.removed} onOpen={() => openPanel(paneKey, binding, { kind: 'chain', turnId: entry.turnId, firstStepId: entry.firstStepId })} />
  }
}

/**
 * Re-keyed by the conversation: a pane whose session changes (/clear, relay, rebuild) mounts a fresh chat that reads no
 * scroll, fold or panel state of the old one (all three memories are keyed by pane AND binding).
 */
export function ChatView(props: ChatViewProps) {
  // No session id (provenance cleared it while /clear, relay or rebuild is under way) is unreadable whatever turns are still
  // held (plan D3): nothing of the old transcript is drawn and no memory is read or written under an empty binding.
  if (!props.sessionId) {
    return (
      <div data-testid="chat-view" className="flex h-full min-h-0 flex-col">
        <ChatHeader title={props.title} status={props.status} />
        <div className="min-h-0 flex-1"><UnreadableState reason="no_session" onSwitchToTerminal={props.onSwitchToTerminal} /></div>
      </div>
    )
  }
  const binding = conversationBinding(props.hostId, props.sessionId)
  return <ChatViewBody key={binding} binding={binding} {...props} />
}

const NO_UNITS: SearchUnit[] = []

function ChatViewBody({ binding, paneKey, hostId, sessionId, title, status, queued, background, turns, unreadable, pending: firstPage, onRetry, onSwitchToTerminal, input, active, visible, capabilities, hasMoreBefore, paging, onLoadOlder, generation, detached, onReturnToLive, onCancelJump }: ChatViewProps & { binding: string }) {
  const t = useI18nStore((s) => s.t)
  const fold = usePaneFoldStore(`${paneKey}\0${binding}`)
  const entries = useMemo(() => buildChat(turns), [turns])
  const hasItems = turns.some((x) => x.items.length > 0)
  const reason: UnreadableReason | null = unreadable ?? (hasItems ? null : 'empty')
  const progress = [...entries].reverse().find((e) => e.kind === 'work' && e.run.running)
  const latest = progress?.kind === 'work' ? progress.run.latest : undefined

  // Placed from the pane's memory on the first run (a remount), then follows growth only for a reader at the bottom.
  const findMemory = findKey(paneKey, sessionId ?? '')
  const find = useFindState(findMemory)
  const scroll = useTranscriptScroll(undefined, find.open, { paneId: chatScrollKey(paneKey, binding), view: 'chat' })
  const { attach, onScroll: onBoxScroll, follow, shiftBy } = scroll
  const liveOn = liveLine(turns, status) !== null
  // What waits to be read ends the stream: it coming and going moves the end like the live line does, so a reader at the bottom follows it.
  const pending = usePendingEntries(paneKey, hostId, sessionId ?? '')
  const headerQueued = shownHeaderQueue(queued, status)
  const queuedSig = queuedSignature(headerQueued)
  useEffect(() => { follow() }, [follow, entries, liveOn, pending, queuedSig])
  // The intent to reach the end: armed only when its own returnToLive call says it landed on the live window, and void once a jump was
  // requested after the press (#4273). `armed` holds the jump seq of the press.
  const armed = useRef<number | null>(null)
  const [landed, setLanded] = useState(0)
  const { toBottom: scrollToBottom } = scroll
  useEffect(() => {
    const at = armed.current
    if (at === null) return
    armed.current = null
    if (lastJumpSeq(findMemory) === at) scrollToBottom()
  }, [landed, findMemory, scrollToBottom])
  const toBottom = useCallback(() => {
    if (!detached) { onCancelJump?.(); scrollToBottom(); return }
    const at = lastJumpSeq(findMemory)
    void onReturnToLive?.().then((ok) => { if (ok) { armed.current = at; setLanded((n) => n + 1) } })
  }, [detached, onReturnToLive, onCancelJump, findMemory, scrollToBottom])
  // A message sent from a history window would never show in it (#4567).
  useOnUserSend(paneKey, hostId, sessionId ?? '', useCallback(() => { if (detached) toBottom() }, [detached, toBottom]))
  const [boxEl, setBoxEl] = useState<HTMLDivElement | null>(null)
  const setBox = useCallback((node: HTMLDivElement | null) => { setBoxEl(node); attach(node) }, [attach])
  // Older pages as the reader goes up (the deck's rule, useOlderTurns); the place is kept when one lands above.
  const load = useCallback(() => onLoadOlder?.(), [onLoadOlder])
  const older = useOlderTurns({ box: boxEl, hasMore: !!hasMoreBefore && !!onLoadOlder, paging: !!paging, firstTurn: turns[0]?.index ?? null, generation: generation ?? 0, placed: scroll.placed, load, shiftBy })
  // After the older-turns hook: its place-keeping must not undo a jump made in the commit that brought the page.
  useJumpTarget({ key: findMemory, box: boxEl, units: () => chatUnits(turns), fold, release: scroll.release, generation: generation ?? 0 })
  const onScroll = (e: UIEvent<HTMLDivElement>) => { onBoxScroll(e); older.onScroll() }
  const waiting = reason === 'empty' && (pending.some((e) => e.state !== 'superseded') || headerQueued.length > 0)
  // The search index exists only while the bar is open (#2665).
  const findUnits = useMemo<SearchUnit[]>(() => (find.open ? chatUnits(turns) : NO_UNITS), [find.open, turns])
  const closeBar = useCallback(() => {
    closeFind(findMemory)
    focusSessionInput(boxEl?.closest<HTMLElement>('[data-testid="session-view-chat"]') ?? null, { request: true })
  }, [findMemory, boxEl])

  return (
    <ConversationHostContext.Provider value={hostId}>
    <FoldContext.Provider value={fold}>
      <div data-testid="chat-view" className="h-full min-h-0">
        {reason ? (
          // Nothing to read, so nothing a panel could show: no split, whatever the panel memory holds.
          <div className="flex h-full min-h-0 flex-col">
            <ChatHeader title={title} status={status} latest={latest} />
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {!waiting && (
                <div className="min-h-0 flex-1">
                  {reason === 'empty' && firstPage
                    ? <div data-testid="chat-loading" className="flex h-full items-center justify-center deck-t-up text-text-muted">{t('deck.loading')}</div>
                    : <UnreadableState reason={reason} onRetry={onRetry} onSwitchToTerminal={onSwitchToTerminal} />}
                </div>
              )}
              {/* mounted even with nothing to draw: it reports the header's rows to the take-back, the empty list too */}
              {reason === 'empty' && <div className="p-4 empty:hidden"><PendingTail layout="chat" paneKey={paneKey} hostId={hostId} sessionId={sessionId ?? ''} entries={pending} queued={headerQueued} onSwitchToTerminal={onSwitchToTerminal} /></div>}
            </div>
            {input}
          </div>
        ) : (
          <SessionSidebar paneKey={paneKey} binding={binding} hostId={hostId} sessionId={sessionId ?? ''} visible={visible} chat>
          <SessionPanelSplit paneKey={paneKey} binding={binding} turns={turns} active={active} visible={visible} status={status} capabilities={capabilities}>
            <ChatHeader title={title} status={status} latest={latest} />
            {find.open && <FindBar memoryKey={findMemory} owner={paneKey} container={boxEl} units={findUnits} fold={fold} onClose={closeBar} onJump={scroll.release} isFocusTarget={active} />}
            <div className="relative flex min-h-0 flex-1 flex-col">
            <div ref={setBox} onScroll={onScroll} data-testid="chat-scroll" aria-label={t('chat.transcript')} style={{ overflowAnchor: 'none' }} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <StatusOverlay>
                {paging && <div data-testid="chat-paging">{t('deck.paging')}</div>}
              </StatusOverlay>
              {/* In the flow, on top of the content: it scrolls away with it, and arrives in the commit of the last page. */}
              {hasMoreBefore === false && <div data-testid="chat-history-start" className="deck-t-down text-text-muted">{t('deck.history_start')}</div>}
              {groupByTurn(entries).map((g) => (
                <div key={g.turnIndex} data-turn-index={g.turnIndex} className={`${SCROLL_ANCHOR_CLASS} space-y-3`}>
                  {g.entries.map((e) => <Entry key={e.key} entry={e} paneKey={paneKey} binding={binding} />)}
                  {(() => { const tn = turns.find((x) => x.index === g.turnIndex); return tn ? <DoneTurnLine turn={tn} background={tn === turns[turns.length - 1] ? background : undefined} /> : null })()}
                </div>
              ))}
              {detached && <NewerBelowRow testId="chat-newer-below" onClick={toBottom} />}
              <LiveTurnLine turns={turns} status={status} background={background} />
              <PendingTail layout="chat" paneKey={paneKey} hostId={hostId} sessionId={sessionId ?? ''} entries={pending} queued={headerQueued} onSwitchToTerminal={onSwitchToTerminal} />
            </div>
            {scroll.placed && (!scroll.atBottom || detached) && <ToBottomButton testId="chat-to-bottom" onClick={toBottom} />}
            </div>
            {input}
          </SessionPanelSplit>
          </SessionSidebar>
        )}
      </div>
    </FoldContext.Provider>
    </ConversationHostContext.Provider>
  )
}

/** Entries grouped by their turn (a merged peer line sits in the turn it started in), in order. */
function groupByTurn(entries: ChatEntry[]): Array<{ turnIndex: number; entries: ChatEntry[] }> {
  const out: Array<{ turnIndex: number; entries: ChatEntry[] }> = []
  for (const e of entries) {
    const last = out[out.length - 1]
    if (last && last.turnIndex === e.turnIndex) last.entries.push(e)
    else out.push({ turnIndex: e.turnIndex, entries: [e] })
  }
  return out
}
