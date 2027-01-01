// spa/src/components/deck/ChatPane.tsx — what a session pane shows in its chat view (U3 plan D1, D11): the conversation the
// pane holds (`useConversationOfPane`, mounted by SessionPaneContent for every view) as the chat, or why it cannot be read,
// or the loading moment. The twin of DeckPane: same states, the chat's own wording (UnreadableState). Takes focus when the
// pane switches to it (the input first), and hands its footer the same context the deck does.
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { focusSessionInput } from './focus-input'
import { fromRightPanel } from './find-target'
import { isFindShortcut } from '../../lib/find-shortcut'
import { findKey, requestFind } from '../../lib/conversations/find-memory'
import { useActivationFocus } from '../../hooks/useActivationFocus'
import type { PaneConversation, PaneConversationUnreadable } from '../../hooks/useConversationOfPane'
import { firstPagePending, useConversationStore } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNoPaneComposer } from '../../lib/conversations/pane-composer'
import { ChatHeader } from './ChatHeader'
import { ChatView } from './ChatView'
import type { DeckViewProps } from './DeckView'
import { footerContext } from './footer-context'
import { UnreadableState, type UnreadableReason } from './UnreadableState'
import { usePaneFileDrop } from '../../hooks/usePaneFileDrop'
import { useDeckTypeStyle } from '../../lib/conversations/deck-type'

interface Props {
  paneId: string
  conversation: PaneConversation
  /** The tab's name, for the header until the conversation brings its own title. */
  title: string
  isActive: boolean
  isFocusTarget: boolean
  /** Absent for a worker (no terminal view). */
  onSwitchToTerminal?: () => void
  footer?: DeckViewProps['footer']
}

const REASON: Record<PaneConversationUnreadable, UnreadableReason> = {
  no_session: 'no_session', not_found: 'not_found', provider_unsupported: 'unsupported', unreachable: 'offline',
}

export function ChatPane({ paneId, conversation, title, isActive, isFocusTarget, onSwitchToTerminal, footer }: Props) {
  const t = useI18nStore((s) => s.t)
  const typeStyle = useDeckTypeStyle()
  const ref = useRef<HTMLDivElement>(null)
  const drop = usePaneFileDrop(ref)
  // Switching to the chat focuses its input when it has one (plan D2), else the frame (loading, unreadable).
  // When the input is not there yet (the conversation is still resolving) the frame takes the focus and the input is taken when it shows up.
  const wantsInput = useRef(false)
  useActivationFocus(isActive, isFocusTarget, (cause) => {
    const r = focusSessionInput(ref.current, { request: cause === 'request' })
    if (r === 'focused') { wantsInput.current = false; return }
    if (r === 'no_input') { ref.current?.focus(); wantsInput.current = true; return }
    if (r === 'asking') ref.current?.focus() // the dock card is the thing to answer
  }, { raf: true })
  useEffect(() => {
    if (!wantsInput.current) return
    if (!isActive || !isFocusTarget) { wantsInput.current = false; return } // gone to the back meanwhile: no retries for a pane that is not in front
    const r = focusSessionInput(ref.current, { frameOnly: true })
    if (r !== 'no_input') wantsInput.current = false // taken, or the reader went elsewhere meanwhile: no more retries
  })

  const ready = conversation.state === 'ready' ? conversation : null
  const doc = ready?.entry?.doc
  const items = useMemo(() => (doc ? doc.turns.flatMap((x) => x.items) : []), [doc])

  const hostId = ready?.hostId
  const sessionId = ready?.sessionId
  const onReturnToLive = useCallback(() => (hostId && sessionId ? useConversationStore.getState().returnToLive(hostId, sessionId) : Promise.resolve(false)), [hostId, sessionId])
  const onCancelJump = useCallback(() => { if (hostId && sessionId) useConversationStore.getState().cancelJump(hostId, sessionId) }, [hostId, sessionId])
  const onLoadOlder = useCallback(() => { if (hostId && sessionId) void useConversationStore.getState().loadBefore(hostId, sessionId) }, [hostId, sessionId])

  const onLoadNewer = useCallback(() => { if (hostId && sessionId) void useConversationStore.getState().loadAfter(hostId, sessionId) }, [hostId, sessionId])

  // ⌘F searches this conversation — only while the focus is in this pane (the terminal's and the editor's ⌘F are not ours).
  const onFindKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (conversation.state !== 'ready' || !isFindShortcut(e.nativeEvent) || fromRightPanel(e.target)) return
    e.preventDefault()
    e.stopPropagation()
    requestFind(findKey(paneId, conversation.sessionId))
  }

  const frame = (reason: UnreadableReason, onRetry?: () => void) => (
    <div data-testid="chat-view" className="flex h-full min-h-0 flex-col">
      <ChatHeader title={title} status="unknown" />
      <div className="min-h-0 flex-1"><UnreadableState reason={reason} onRetry={onRetry} onSwitchToTerminal={onSwitchToTerminal} /></div>
    </div>
  )

  const failed = ready?.entry?.status === 'error' && ready.entry.doc.turns.length === 0
  useNoPaneComposer(paneId, failed)

  let body
  if (conversation.state === 'off') {
    // Not a Claude Code session (or its host does not serve conversations): nothing to read, and no auto-switch.
    body = <ChatView paneKey={paneId} hostId="" sessionId={null} title={title} status="unknown" turns={[]} onSwitchToTerminal={onSwitchToTerminal} active={false} visible={false} />
  } else if (conversation.state === 'unreadable') {
    body = frame(REASON[conversation.reason], conversation.retry)
  } else if (!ready || !ready.entry || ready.entry.status === 'unreadable') {
    body = <div data-testid="chat-loading" className="flex h-full items-center justify-center text-sm text-text-muted">{t('deck.loading')}</div>
  } else if (failed) {
    body = frame('offline')
  } else {
    const { entry } = ready
    body = (
      <ChatView paneKey={paneId} hostId={ready.hostId} sessionId={ready.sessionId} title={entry.doc.header?.title || title}
        status={entry.doc.header?.status ?? 'unknown'} pending={firstPagePending(entry)} queued={entry.doc.header?.queued} background={entry.doc.header?.background} turns={entry.doc.turns} hasMoreBefore={entry.doc.hasMoreBefore} paging={entry.paging} pagingNewer={entry.pagingNewer} onLoadNewer={onLoadNewer} generation={entry.doc.generation} detached={entry.doc.detached} onReturnToLive={onReturnToLive} onCancelJump={onCancelJump} onLoadOlder={onLoadOlder} onSwitchToTerminal={onSwitchToTerminal}
        input={footer?.(footerContext(paneId, ready.hostId, ready.sessionId, entry.doc, items, onSwitchToTerminal))}
        active={isActive && isFocusTarget} visible={isActive} capabilities={entry.doc.capabilities ?? undefined} />
    )
  }
  return (
    <div ref={ref} tabIndex={-1} data-testid="session-view-chat" style={typeStyle} className="absolute inset-0 bg-surface-primary outline-none" onKeyDown={onFindKey} {...drop.handlers}>
      {body}
      {drop.overlay}
    </div>
  )
}
