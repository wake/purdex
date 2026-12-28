// A jump request brings one bubble or peer line of the chat into view (see DeckView.jump.test.tsx for the deck).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ChatView, type ChatViewProps } from './ChatView'
import { installFakeLayout, layout, turnTop, uninstallFakeLayout } from './older-turns-layout'
import { chatScrollKey, clearAllPanels, conversationBinding } from '../../lib/conversations/panel-memory'
import { forgetFolds } from '../../lib/conversations/fold-memory'
import { forgetScrollMemo } from '../../lib/nex/transcript-scroll-memory'
import { findKey } from '../../lib/conversations/find-memory'
import { userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, readJump, requestJump } from '../../lib/conversations/jump-memory'
import type { ConversationItem } from '../../lib/conversations/types'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'

const PANE = 'chat-jump'
const KEY = findKey(PANE, 'session-1')
const CENTRE = 810 // box 400 high, the item 20 high and 1000 below its top: 1000 - (400 - 20) / 2

const user = (id: string, index: number): ConversationItem => ({ type: 'user', id, at: 1, index, text: `msg ${id}`, source: 'user' })
const peer = (id: string, index: number): ConversationItem =>
  ({ type: 'user', id, at: 1, index, text: `msg ${id}`, source: 'peer', from: { kind: 'peer', name: 'host/a' } }) as ConversationItem
const turns: PanelTurn[] = [
  { id: 't0', index: 0, items: [user('u0', 0), peer('p0', 1)] },
  { id: 't1', index: 1, items: [user('u1', 0)] },
]
const props = (over: Partial<ChatViewProps> = {}): ChatViewProps =>
  ({ paneKey: PANE, hostId: 'h', sessionId: 'session-1', title: 't', status: 'idle', turns, onSwitchToTerminal: vi.fn(), active: true, visible: true, ...over })

HTMLElement.prototype.scrollTo = function () {} as never
const geometry = (box: HTMLElement) => {
  const s = { top: 1500 }
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 2000 })
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 500 })
  Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => s.top, set: (v: number) => { s.top = v } })
  box.scrollTo = vi.fn((o: ScrollToOptions) => { s.top = Math.min(o.top ?? 0, 1500) }) as never
  return s
}

beforeEach(() => {
  cleanup(); clearAllPanels(); forgetFolds(`${PANE}\0${conversationBinding('h', 'session-1')}`)
  forgetScrollMemo(chatScrollKey(PANE, conversationBinding('h', 'session-1')))
  forgetJumpsOfPane(PANE)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const inBox = this.hasAttribute('data-search-unit') || this.hasAttribute('data-turn-index')
    return { top: inBox ? 1000 : 0, height: inBox ? 20 : 400, bottom: 0, left: 0, right: 0, width: 600, x: 0, y: 0, toJSON: () => ({}) }
  })
})
afterEach(() => { vi.restoreAllMocks() })

describe('a jump request in the chat', { timeout: 30_000 }, () => {
  it('a user bubble is centred by its unit, then the request is cleared', () => {
    render(<ChatView {...props()} />)
    const s = geometry(screen.getByTestId('chat-scroll'))
    act(() => { requestJump(KEY, { unitId: userUnitId('u1'), turnIndex: 1 }) })
    expect(s.top).toBe(1500 + CENTRE)
    expect(readJump(KEY)).toBeNull()
  })

  it('a peer line has no unit of its own: the turn that holds it is centred', () => {
    render(<ChatView {...props()} />)
    const s = geometry(screen.getByTestId('chat-scroll'))
    act(() => { requestJump(KEY, { unitId: userUnitId('p0'), turnIndex: 0 }) })
    expect(s.top).toBe(1500 + CENTRE)
    expect(readJump(KEY)).toBeNull()
  })
})

describe('a jump request in the chat, with an older page landing in the same commit', { timeout: 30_000 }, () => {
  beforeEach(() => { installFakeLayout() })
  afterEach(() => { uninstallFakeLayout() })

  const from = (first: number): PanelTurn[] =>
    Array.from({ length: 15 - first }, (_, i) => ({ id: `t${first + i}`, index: first + i, items: [user(`u${first + i}`, 0)] }))

  it('the place kept for the older page does not undo the jump', () => {
    const view = render(<ChatView {...props({ turns: from(10), hasMoreBefore: true, onLoadOlder: vi.fn() })} />)
    const box = screen.getByTestId('chat-scroll')
    act(() => { box.scrollTop = 300; fireEvent.scroll(box) })
    act(() => {
      requestJump(KEY, { unitId: 'peer:none', turnIndex: 12 })
      view.rerender(<ChatView {...props({ turns: from(8), hasMoreBefore: true, onLoadOlder: vi.fn() })} />)
    })
    expect(turnTop(box, 12)).toBe((layout.client - layout.turnH) / 2)
    expect(readJump(KEY)).toBeNull()
  })
})
