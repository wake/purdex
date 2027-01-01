// What is sent but not yet in the transcript draws `[Image: source: <path>]` as the same thumbnail tag the transcript's row will
// (so the message does not change height when the row comes). Only the person's own words are read: a peer's line stays text.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueuedMessages } from './QueuedMessages'
import { PendingTail } from './PendingTail'
import { ConversationHostContext } from './conversation-host'
import { clearFsImages } from '../../lib/conversations/fs-image'
import { PNG_BYTES } from '../../lib/conversations/image-fixtures'
import { clearAllSendQueues } from '../../lib/conversations/send-queue'
import type { QueueEntry } from '../../lib/conversations/send-queue'
import type { HeaderQueued } from '../../lib/conversations/types'

const mocks = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('../../lib/fs-backend-daemon', () => ({ createDaemonBackendForHost: () => ({ read: mocks.read }) }))

const MARK = '[Image: source: /x/a.png]'
const MSG = `before ${MARK} after`
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
const withHost = (ui: React.ReactElement, host: string | null = 'h') => <ConversationHostContext.Provider value={host}>{ui}</ConversationHostContext.Provider>
const entry = (state: QueueEntry['state']): QueueEntry => ({ id: 'e1', ids: ['e1'], text: MSG, state, createdAt: 1, undoUntil: 2, startedAt: 1 } as QueueEntry)
const noop = () => {}
const bubbles = (state: QueueEntry['state'], layout: 'deck' | 'chat', onUndo = noop) =>
  <QueuedMessages entries={[entry(state)]} layout={layout} onUndo={onUndo} onResend={noop} onDismiss={noop} />
const tail = (queued: HeaderQueued[]) => <PendingTail paneKey="p-img" hostId="h" sessionId="s" entries={[]} queued={queued} />
const line = (source: string): HeaderQueued => ({ text: MSG, at: 1, source })

/** The tag in place of the path, the text around it kept. */
const expectTag = (el: HTMLElement) => {
  expect(within(el).getByTestId('sent-image-tag')).toBeInTheDocument()
  expect(el.textContent).not.toContain('/x/a.png')
  expect(el.textContent).toContain('before ')
  expect(el.textContent).toContain(' after')
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:pending/1')
  URL.revokeObjectURL = vi.fn()
  mocks.read.mockReset().mockResolvedValue(PNG_BYTES)
})
afterEach(() => { cleanup(); clearFsImages(); clearAllSendQueues() })

describe.each(['deck', 'chat'] as const)('a pending bubble (%s)', (layout) => {
  it('is a skeleton tag while read, then the picture in a box of the same size', async () => {
    let done!: (b: Uint8Array) => void
    mocks.read.mockReturnValueOnce(new Promise((res) => { done = res }))
    render(withHost(bubbles('sending', layout)))
    expectTag(screen.getByTestId('queued-message'))
    const box = screen.getByTestId('attachment-skeleton').parentElement as HTMLElement
    expect(box).toHaveClass('h-12', 'w-12')
    done(PNG_BYTES)
    await flush()
    const img = screen.getByRole('img', { name: 'a.png' })
    expect(screen.queryByTestId('attachment-skeleton')).toBeNull()
    expect(img.parentElement).toHaveClass('h-12', 'w-12')
  })

  it('a failed one draws the tag too, with its buttons', () => {
    render(withHost(bubbles('failed', layout)))
    expectTag(screen.getByTestId('queued-message'))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
  })
})

describe('the picture inside a click-to-take-back bubble', () => {
  it('opens and closes the lightbox without taking the message back; the text still takes it back', async () => {
    const onUndo = vi.fn()
    render(withHost(bubbles('undo', 'deck', onUndo)))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'View a.png' }))
    fireEvent.click(screen.getByTestId('image-lightbox'))
    expect(screen.queryByTestId('image-lightbox')).toBeNull()
    expect(onUndo).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('before', { exact: false }))
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('a click on the tag takes nothing back while the picture is read, nor when the read failed', async () => {
    const onUndo = vi.fn()
    let fail!: (e: Error) => void
    mocks.read.mockReturnValueOnce(new Promise((_, rej) => { fail = rej }))
    render(withHost(bubbles('undo', 'deck', onUndo)))
    await flush()
    fireEvent.click(screen.getByTestId('attachment-skeleton'))
    fail(new Error('gone'))
    await flush()
    fireEvent.click(screen.getByTestId('attachment-name'))
    expect(onUndo).not.toHaveBeenCalled()
  })
})

describe('Claude Code\'s queue line', () => {
  it('the person\'s own line draws the tag', async () => {
    render(withHost(tail([line('user')])))
    expectTag(screen.getByTestId('header-queued'))
    await flush()
    expect(mocks.read).toHaveBeenCalledWith('/x/a.png', expect.any(AbortSignal))
  })

  it.each(['peer', 'brand-new-source'])('a %s line stays text and reads nothing', async (source) => {
    render(withHost(tail([line(source)])))
    await flush()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sent-image-tag')).toBeNull()
    expect(screen.getByTestId('header-queued').textContent).toContain(MARK)
  })
})

// #4575: the daemon calls a peer's wrapper the person's when a preface line (or the escaped form) comes first
describe.each(['<cross-session-message from="x">', '<\\cross-session-message from="x">'])('a queue line called the person\'s that holds a peer\'s wrapper (%s)', (open) => {
  it('stays text and reads nothing', async () => {
    render(withHost(tail([{ text: `Another session sent a message:\n${open}see ${MARK}`, at: 1, source: 'user' }])))
    await flush()
    expect(mocks.read).not.toHaveBeenCalled()
    expect(screen.queryByTestId('sent-image-tag')).toBeNull()
    expect(screen.getByTestId('header-queued').textContent).toContain(MARK)
  })
})

describe('a wrapper the person quotes in the middle of their own words', () => {
  it('does not take the pictures of that line away', async () => {
    render(withHost(tail([{ text: `what does <cross-session-message> mean in ${MARK}`, at: 1, source: 'user' }])))
    expect(screen.getByTestId('sent-image-tag')).toBeInTheDocument()
  })
})

describe('without a host', () => {
  it('nothing is read, in the bubble or the line', async () => {
    render(withHost(<>{bubbles('sending', 'deck')}{tail([line('user')])}</>, null))
    await flush()
    expect(screen.getAllByTestId('sent-image-tag')).toHaveLength(2)
    expect(mocks.read).not.toHaveBeenCalled()
  })
})
