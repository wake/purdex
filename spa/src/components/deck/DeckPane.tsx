// spa/src/components/deck/DeckPane.tsx — what a session pane shows in its deck view, given the conversation the pane holds
// (`useConversationOfPane`, mounted by SessionPaneContent for every view): the unreadable state (D11), the loading
// moment, or the deck. Takes focus when the pane switches to it, as the placeholder did.
import { useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { focusSessionInput } from './focus-input'
import { fromRightPanel } from './find-target'
import { isFindShortcut } from '../../lib/find-shortcut'
import { findKey, requestFind } from '../../lib/conversations/find-memory'
import { useActivationFocus } from '../../hooks/useActivationFocus'
import type { PaneConversation } from '../../hooks/useConversationOfPane'
import { useI18nStore } from '../../stores/useI18nStore'
import { conversationBinding, openPanel, type PanelContent } from '../../lib/conversations/panel-memory'
import { useNoPaneComposer } from '../../lib/conversations/pane-composer'
import { ConversationHostContext } from './conversation-host'
import { DeckUnreadable } from './DeckUnreadable'
import { DeckView, type DeckViewProps } from './DeckView'
import { SessionPanelSplit } from './SessionPanelSplit'
import { SessionSidebar } from './SessionSidebar'
import { usePaneFileDrop } from '../../hooks/usePaneFileDrop'
import { useDeckTypeStyle } from '../../lib/conversations/deck-type'

interface Props {
  paneId: string
  conversation: PaneConversation
  isActive: boolean
  isFocusTarget: boolean
  /** Absent for a worker (no terminal view): the deck then offers no way to switch to one. */
  onSwitchToTerminal?: () => void
  footer?: DeckViewProps['footer']
  /** See `DeckViewProps.live`. */
  live?: DeckViewProps['live']
  /** See `DeckViewProps.tail`. */
  tail?: DeckViewProps['tail']
  /** See `DeckViewProps.seat`. */
  seat?: DeckViewProps['seat']
}

export function DeckPane({ paneId, conversation, isActive, isFocusTarget, onSwitchToTerminal, footer, live, tail, seat }: Props) {
  const t = useI18nStore((s) => s.t)
  const typeStyle = useDeckTypeStyle()
  const ref = useRef<HTMLDivElement>(null)
  const drop = usePaneFileDrop(ref)
  // Switching to the deck focuses its input when it has one (plan D2), else the frame (loading, unreadable).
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

  // Stable, so a live update re-draws only the turn that changed (DeckView memoizes its turns).
  const binding = conversation.state === 'ready' ? conversationBinding(conversation.hostId, conversation.sessionId) : ''
  const onOpenPanel = useCallback((content: PanelContent) => openPanel(paneId, binding, content), [paneId, binding])

  // ⌘F searches this conversation — only while the focus is in this pane (the terminal's and the editor's ⌘F are not ours).
  const onFindKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (conversation.state !== 'ready' || !isFindShortcut(e.nativeEvent) || fromRightPanel(e.target)) return
    e.preventDefault()
    e.stopPropagation()
    requestFind(findKey(paneId, conversation.sessionId))
  }

  const entry = conversation.state === 'ready' ? conversation.entry : undefined
  const failed = entry?.status === 'error' && entry.doc.turns.length === 0
  const empty = entry?.status === 'live' && entry.doc.turns.length > 0 && entry.doc.turns.every((tn) => tn.items.length === 0)
  useNoPaneComposer(paneId, failed || empty)

  let body
  if (conversation.state === 'off') {
    // The pane is not a Claude Code session (or its host does not serve conversations): nothing to read, and no auto-switch.
    body = <DeckUnreadable reason="no_session" onSwitchToTerminal={onSwitchToTerminal} />
  } else if (conversation.state === 'unreadable') {
    body = <DeckUnreadable reason={conversation.reason} retry={conversation.retry} onSwitchToTerminal={onSwitchToTerminal} />
  } else if (conversation.state === 'resolving' || !conversation.entry || conversation.entry.status === 'unreadable') {
    body = <div data-testid="deck-loading" className="flex h-full items-center justify-center text-sm text-text-muted">{t('deck.loading')}</div>
  } else if (failed) {
    body = <DeckUnreadable reason="unreachable" onSwitchToTerminal={onSwitchToTerminal} />
  } else if (empty) {
    // D11 / spec §7: a first turn with no items is unreadable, not a deck with nothing in it. It becomes the deck by itself
    // the moment an item lands.
    body = <DeckUnreadable reason="empty" onSwitchToTerminal={onSwitchToTerminal} />
  } else {
    const { hostId, sessionId, entry } = conversation
    body = (
      <ConversationHostContext.Provider value={hostId}>
      <SessionSidebar paneKey={paneId} binding={binding} hostId={hostId} sessionId={sessionId} visible={isActive}>
      <SessionPanelSplit paneKey={paneId} binding={binding} turns={entry.doc.turns} active={isActive && isFocusTarget} visible={isActive} status={entry.doc.header?.status ?? 'unknown'} capabilities={entry.doc.capabilities ?? undefined}>
        <DeckView key={sessionId} paneId={paneId} hostId={hostId} sessionId={sessionId} entry={entry}
          onSwitchToTerminal={onSwitchToTerminal} footer={footer} onOpenPanel={onOpenPanel} live={live} tail={tail} seat={seat} active={isActive && isFocusTarget} />
      </SessionPanelSplit>
      </SessionSidebar>
      </ConversationHostContext.Provider>
    )
  }
  return (
    <div ref={ref} tabIndex={-1} data-testid="session-view-deck" style={typeStyle} className="absolute inset-0 bg-surface-primary outline-none" onKeyDown={onFindKey} {...drop.handlers}>
      {body}
      {drop.overlay}
    </div>
  )
}
