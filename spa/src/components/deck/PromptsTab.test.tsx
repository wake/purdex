// The "my messages" tab, drawn inside the real sidebar (spec §4.3).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionSidebar } from './SessionSidebar'
import { emptyDoc } from '../../lib/conversations/model'
import type { PromptEntry, PromptsPage } from '../../lib/conversations/api'
import { findKey } from '../../lib/conversations/find-memory'
import { userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, readJump } from '../../lib/conversations/jump-memory'
import { forgetSidebar, openSidebarTab, readSidebar } from '../../lib/conversations/sidebar-memory'
import type { ConversationItem, Snapshot, Turn } from '../../lib/conversations/types'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { resetConversationStore, useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useNexHostStore } from '../../stores/useNexHostStore'

const fetchPrompts = vi.hoisted(() => vi.fn())
const fetchSnapshot = vi.hoisted(() => vi.fn())
vi.mock('../../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../../lib/conversations/api')>()), fetchPrompts, fetchConversationSnapshot: fetchSnapshot,
}))
vi.mock('../../lib/conversations/ws', () => ({ openConversationSocket: () => ({ close: () => {} }) }))
const realJumpTo = useConversationStore.getState().jumpTo

const P = 'pane-prompts'
const B = 'h\0s1'
const KEY = findKey(P, 's1')
const t = useI18nStore.getState().t

const OLD = new Date(2020, 0, 2, 3, 4).getTime()
const NOW = Date.now()
const prompt = (id: string, turn_index: number, text: string, at = NOW): PromptEntry => ({ id, turn_index, item_index: 0, at, source: 'user', text })
const PAGE: PromptsPage = { prompts: [prompt('u9', 9, 'newest words'), prompt('u1', 1, 'old words', OLD)] }

const user = (id: string, index: number, text: string, source = 'user') => ({ type: 'user', id, at: NOW, index, text, source }) as ConversationItem
const turn = (index: number, ...items: ConversationItem[]): Turn => ({ id: `t${index}`, index, started_at: 1, outcome: 'done', items })
const setTurns = (turns: Turn[]) => {
  const entry: ConversationEntry = { doc: { ...emptyDoc(), turns }, status: 'live', reason: '', paging: false, subagents: {} }
  act(() => useConversationStore.setState({ byKey: { [B]: entry } }))
}

const jumpTo = vi.fn<(h: string, s: string, id: string) => Promise<string>>()
const rows = () => screen.queryAllByTestId('prompt-row')
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const mount = async (width = 1000) => {
  render(<SessionSidebar paneKey={P} binding={B} hostId="h" sessionId="s1" widthOverride={width}><div /></SessionSidebar>)
  await flush()
}
const click = async (text: string) => {
  fireEvent.click(screen.getByText(text))
  await flush()
}

beforeEach(() => {
  fetchPrompts.mockReset().mockResolvedValue(PAGE)
  jumpTo.mockReset().mockResolvedValue('ok')
  forgetSidebar(P); forgetJumpsOfPane(P)
  useLayoutStore.setState({ sessionSidebarHidden: false })
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.prompts.v1'] } } } as never)
  useConversationStore.setState({ byKey: {}, jumpTo })
  setTurns([turn(9, user('u9', 0, 'newest words'))])
  openSidebarTab(P, B, 'prompts')
})
afterEach(() => { cleanup(); useNexHostStore.setState({ byHost: {} }) })

describe('PromptsTab', () => {
  it('draws each prompt as its time and the start of its text, newest first', async () => {
    await mount()
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
    expect(fetchPrompts.mock.calls[0].slice(0, 2)).toEqual(['h', 's1'])
    expect(fetchPrompts.mock.calls[0][2]).toMatchObject({ limit: 100 })
    expect(rows().map((r) => r.textContent)).toEqual([
      `${formatHandoffTime(NOW, Date.now())}newest words`,
      `${formatHandoffTime(OLD, Date.now())}old words`,
    ])
  })

  it('the end says it is loading while there is a cursor, and the start of the conversation when there is none', async () => {
    fetchPrompts.mockResolvedValueOnce({ ...PAGE, cursor: 'c1' }).mockReturnValue(new Promise(() => {}))
    await mount()
    expect(screen.getByText(t('deck.paging'))).toBeTruthy()
    cleanup(); forgetSidebar(P); openSidebarTab(P, B, 'prompts')
    fetchPrompts.mockReset().mockResolvedValue(PAGE)
    await mount()
    expect(screen.getByText(t('deck.history_start'))).toBeTruthy()
    expect(screen.queryByText(t('deck.paging'))).toBeNull()
  })

  it('a newer message of the loaded conversation appears on top, once, without asking the daemon', async () => {
    await mount()
    setTurns([
      turn(0, user('u0', 0, 'older than the list')),
      turn(9, user('u9', 0, 'newest words')),
      turn(10, user('u10', 0, 'just sent', 'queued'), user('p', 1, 'from a peer', 'peer')),
    ])
    expect(rows().map((r) => r.textContent?.replace(/^[\d: -]+/, ''))).toEqual(['just sent', 'newest words', 'old words'])
    setTurns([turn(10, user('u10', 0, 'just sent', 'queued'))])
    expect(rows()).toHaveLength(3)
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
  })

  it('a row whose message is in a loaded turn goes through jumpTo too, and jumps once that is ok', async () => {
    await mount()
    await click('newest words')
    expect(jumpTo).toHaveBeenCalledWith('h', 's1', 'u9')
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
  })

  it('a row whose message is not loaded asks for its window first, and jumps once that is ok', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await mount()
    await click('old words')
    expect(jumpTo).toHaveBeenCalledWith('h', 's1', 'u1')
    expect(readJump(KEY)).toBeNull()
    await act(async () => { done('ok') })
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u1'), turnIndex: 1 })
  })

  it.each(['item_not_found', 'item_not_shown'])('%s says so under the row and jumps nowhere', async (code) => {
    jumpTo.mockResolvedValue(code)
    await mount()
    await click('old words')
    expect(readJump(KEY)).toBeNull()
    expect(rows()[1].textContent).toContain(t('panel.gone'))
    expect(rows()[0].textContent).not.toContain(t('panel.gone'))
  })

  it.each(['superseded', 'not_ready', 'network', 'not_open'])('%s jumps nowhere and shows nothing', async (code) => {
    jumpTo.mockResolvedValue(code)
    await mount()
    await click('old words')
    expect(readJump(KEY)).toBeNull()
    expect(screen.queryByText(t('panel.gone'))).toBeNull()
  })

  it('an older jump that answers superseded does not override the later one', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValueOnce(new Promise((r) => { done = r }))
    await mount()
    await click('old words')
    await click('newest words')
    await act(async () => { done('superseded') })
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9') })
  })

  it('with the real store, a loaded row clicked while an older window is being read keeps the window and the jump', async () => {
    const snap = (tn: Turn): Snapshot => ({
      conversation: {
        key: { host_id: 'h', provider: 'claude', session_id: 's1' }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle',
        capabilities: { source: 'transcript' }, turns: [tn],
      },
      header: { title: 'T', status: 'idle', backend: 'terminal', live: true },
      window: { first_index: tn.index, last_index: tn.index, total_turns: 10, has_more_before: true },
      cursor: 'e:1',
    })
    let answer!: (s: Snapshot) => void
    fetchSnapshot.mockReset().mockResolvedValueOnce(snap(turn(9, user('u9', 0, 'newest words'))))
      .mockReturnValueOnce(new Promise<Snapshot>((r) => { answer = r }))
    useConversationStore.setState({ byKey: {}, jumpTo: realJumpTo })
    try {
      await act(async () => { useConversationStore.getState().acquire('h', 's1') })
      await mount()
      await click('old words')
      expect(fetchSnapshot).toHaveBeenCalledTimes(2)
      await click('newest words')
      await act(async () => { answer(snap(turn(1, user('u1', 0, 'old words')))) })
      expect(useConversationStore.getState().byKey[B].doc.turns.map((tn) => tn.id)).toEqual(['t9'])
      expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
    } finally {
      cleanup()
      act(() => resetConversationStore())
    }
  })

  it('a narrow pane collapses the content after the jump; a wide one keeps it', async () => {
    await mount(1000)
    await click('newest words')
    expect(readSidebar(P, B).tab).toBe('prompts')
    cleanup()
    await mount(600)
    await click('newest words')
    expect(readSidebar(P, B).tab).toBeNull()
  })

  it('the list scroll is remembered and restored', async () => {
    await mount()
    const box = screen.getByTestId('session-sidebar-scroll')
    box.scrollTop = 40
    fireEvent.scroll(box)
    cleanup()
    await mount()
    expect(screen.getByTestId('session-sidebar-scroll').scrollTop).toBe(40)
    expect(rows()).toHaveLength(2)
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
  })
})
