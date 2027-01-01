// #4567: a history window says that newer messages exist below its last turn; the row goes back to the live window.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { emptyDoc } from '../../lib/conversations/model'
import { findKey } from '../../lib/conversations/find-memory'
import { forgetJumpsOfPane, requestJump } from '../../lib/conversations/jump-memory'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { ChatView } from './ChatView'
import { DeckView } from './DeckView'

const PANE = 'p-row'
const turn: Turn = { id: 't0', index: 0, started_at: 0, outcome: 'done', items: [{ type: 'user', id: 'u0', at: 1, index: 0, text: 'q', source: 'user' } as ConversationItem] }
const entry = (detached: boolean): ConversationEntry => ({ doc: { ...emptyDoc(), turns: [turn], detached }, status: 'live', reason: '', paging: false, subagents: {} })
const returnToLive = vi.fn<() => Promise<boolean>>()

const views = {
  deck: (detached: boolean) => <DeckView paneId={PANE} hostId="h" sessionId="s" entry={entry(detached)} />,
  chat: (detached: boolean) => <ChatView paneKey={PANE} hostId="h" sessionId="s" title="t" status="idle" turns={[turn]} detached={detached} onReturnToLive={returnToLive} active visible />,
}

beforeEach(() => {
  HTMLElement.prototype.scrollTo = (() => {}) as never
  returnToLive.mockReset().mockResolvedValue(true)
  useConversationStore.setState({ returnToLive, loadBefore: vi.fn(async () => {}) })
})
afterEach(() => { cleanup(); forgetJumpsOfPane(PANE); forgetScrollMemosWithPrefix(PANE) })

/** Puts the reader away from the end, so that a scroll seen later is the intent's and not the follow of the stream. */
const scrolledUp = (box: HTMLElement) => {
  Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 })
  Object.defineProperty(box, 'clientHeight', { configurable: true, value: 500 })
  Object.defineProperty(box, 'scrollTop', { configurable: true, writable: true, value: 300 })
  fireEvent.scroll(box)
  const scrollTo = vi.fn()
  box.scrollTo = scrollTo as never
  return scrollTo
}
const press = (view: 'deck' | 'chat') => {
  const { rerender } = render(views[view](true))
  const scrollTo = scrolledUp(screen.getByTestId(`${view}-scroll`))
  fireEvent.click(screen.getByTestId(`${view}-newer-below`))
  return { scrollTo, land: () => rerender(views[view](false)) }
}

describe.each(['deck', 'chat'] as const)('the newer-messages row of the %s', (view) => {
  it('stands right after the last turn of a history window only', () => {
    render(views[view](true))
    const row = screen.getByTestId(`${view}-newer-below`)
    expect(row.previousElementSibling).toHaveAttribute('data-turn-index', '0')
    cleanup()
    render(views[view](false))
    expect(screen.queryByTestId(`${view}-newer-below`)).toBeNull()
  })

  it('goes back to the live window, then to the bottom once it landed', async () => {
    const { scrollTo, land } = press(view)
    expect(returnToLive).toHaveBeenCalledTimes(1)
    expect(scrollTo).not.toHaveBeenCalled()
    land()
    expect(scrollTo).toHaveBeenCalled()
  })

  it('does not scroll when a jump was asked for after the press (#4273)', async () => {
    const { scrollTo, land } = press(view)
    act(() => { requestJump(findKey(PANE, 's'), { unitId: 'peer:none', turnIndex: 99 }) })
    land()
    expect(scrollTo).not.toHaveBeenCalled()
  })
})
