// A conversation that can be read but draws no input says so, for text on its way to it (pane-composer).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { PaneConversation } from '../../hooks/useConversationOfPane'
import { emptyDoc } from '../../lib/conversations/model'
import { hasNoComposer } from '../../lib/conversations/pane-composer'
import type { Turn } from '../../lib/conversations/types'
import type { ConversationEntry } from '../../stores/useConversationStore'
import { ChatPane } from './ChatPane'
import { DeckPane } from './DeckPane'

const noItems: Turn = { id: 't0', index: 0, started_at: 0, outcome: 'done', items: [] }
const ready = (status: ConversationEntry['status'], turns: Turn[]): PaneConversation => ({
  state: 'ready', hostId: 'h', sessionId: 's',
  entry: { doc: { ...emptyDoc(), turns }, status, reason: '', paging: false, subagents: {} },
})
const base = { paneId: 'p', isActive: true, isFocusTarget: false, onSwitchToTerminal: vi.fn() }

describe('a pane without an input', () => {
  const panes = { deck: (c: PaneConversation) => <DeckPane {...base} conversation={c} />, chat: (c: PaneConversation) => <ChatPane {...base} title="t" conversation={c} /> }
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['deck', 'the first turn has nothing in it', ready('live', [noItems]), true],
    ['deck', 'the conversation could not be read', ready('error', []), true],
    ['deck', 'the conversation is still being read', { state: 'resolving' }, false],
    ['chat', 'the conversation could not be read', ready('error', []), true],
    ['chat', 'the conversation is still being read', { state: 'resolving' }, false],
  ] as [keyof typeof panes, string, PaneConversation, boolean][])('%s: %s', (kind, _what, conversation, none) => {
    const { unmount } = render(panes[kind](conversation))
    expect(hasNoComposer('p')).toBe(none)
    unmount()
    expect(hasNoComposer('p')).toBe(false)
  })
})
