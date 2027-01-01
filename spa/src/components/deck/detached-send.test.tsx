// #4567: a deck / chat standing on a history window goes back to the live one when the person sends a message.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { emptyDoc } from '../../lib/conversations/model'
import { clearAllDrafts, draftKey } from '../../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { ChatPane } from './ChatPane'
import { DeckView, type DeckViewProps } from './DeckView'
import { SessionInput } from './SessionInput'

const turn: Turn = { id: 't0', index: 0, started_at: 0, outcome: 'done', items: [{ type: 'user', id: 'u0', at: 1, index: 0, text: 'q', source: 'user' } as ConversationItem] }
const entry = (detached: boolean): ConversationEntry => ({
  doc: { ...emptyDoc(), turns: [turn], detached, capabilities: { source: 'transcript', send: 'prompt' } }, status: 'live', reason: '', paging: false, subagents: {},
})
const footer: DeckViewProps['footer'] = (ctx) => <SessionInput {...ctx} pendingInStream />
const returnToLive = vi.fn(async () => true)
const cancelJump = vi.fn()

const views = {
  deck: (detached: boolean) => <DeckView paneId="p-send" hostId="h" sessionId="s" entry={entry(detached)} footer={footer} />,
  chat: (detached: boolean) => <ChatPane paneId="p-send" title="t" isActive isFocusTarget={false} footer={footer} conversation={{ state: 'ready', hostId: 'h', sessionId: 's', entry: entry(detached) }} />,
}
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
const send = async () => {
  const box = screen.getByRole('textbox')
  fireEvent.change(box, { target: { value: 'hello' } })
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }) })
}

beforeEach(() => {
  HTMLElement.prototype.scrollTo = (() => {}) as never
  returnToLive.mockClear()
  cancelJump.mockClear()
  useConversationStore.setState({ returnToLive, cancelJump, loadBefore: vi.fn(async () => {}) })
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); forgetScrollMemosWithPrefix('p-send'); vi.useRealTimers() })

describe.each(['deck', 'chat'] as const)('sending from a history window in the %s', (view) => {
  it('goes back to the live window and then to the bottom', async () => {
    const { rerender } = render(views[view](true))
    const scrollTo = scrolledUp(screen.getByTestId(`${view}-scroll`))
    await send()
    expect(returnToLive).toHaveBeenCalledTimes(1)
    expect(returnToLive).toHaveBeenCalledWith('h', 's')
    expect(scrollTo).not.toHaveBeenCalled() // the history window is still up
    rerender(views[view](false))
    expect(scrollTo).toHaveBeenCalled()
  })

  it('in the live window drops a jump still being read and leaves a reader who scrolled up where they are', async () => {
    render(views[view](false))
    const box = screen.getByTestId(`${view}-scroll`)
    const scrollTo = scrolledUp(box)
    await send()
    expect(screen.getByTestId('queued-message')).toBeInTheDocument()
    expect(returnToLive).not.toHaveBeenCalled()
    expect(cancelJump).toHaveBeenCalledWith('h', 's') // the later action wins
    expect(scrollTo).not.toHaveBeenCalled()
    expect(box.scrollTop).toBe(300)
  })

  it('sending a failed message again goes back too', async () => {
    vi.useFakeTimers()
    const queue = sendQueueFor(draftKey('p-send', 'h', 's'), () => ({ submit: async () => ({ kind: 'rejected', status: 400, code: 'x' }), interrupt: async () => ({ kind: 'accepted' }) }) as never)
    queue.enqueue('again')
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS))
    const id = queue.entries()[0].id
    render(views[view](true))
    expect(returnToLive).not.toHaveBeenCalled() // a message the queue already holds is not a send
    await act(async () => { queue.resend(id) })
    expect(returnToLive).toHaveBeenCalledTimes(1)
  })
})
