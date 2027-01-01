// spa/src/components/deck/PendingTail.sendnow.test.tsx — deck-send-lingering P3: what a remembered 「強制送出」 looks like on the waiting messages:
// a second ring inside the frame and a lightning mark before the caption, on the App's own entries and on the terminal's rows.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { PendingTail } from './PendingTail'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../../lib/conversations/send-queue'
import { draftKey } from '../../lib/conversations/draft-memory'
import { clearAllTakeBack } from '../../lib/conversations/take-back'
import type { SendNowOutcome, SendOutcome, SendPort } from '../../lib/conversations/send'
import type { HeaderQueued, Stage } from '../../lib/conversations/types'

const KEY = draftKey('p', 'h', 's')
const port: SendPort = {
  submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const row = (text: string, at: number, source = 'user'): HeaderQueued => ({ text, at, source })

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues(); clearAllTakeBack() })

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))

function rig({ stagesHost = true, layout = 'deck' as 'deck' | 'chat' } = {}) {
  const q = sendQueueFor(KEY, () => port)
  if (stagesHost) q.setStagesMode(true)
  q.setEvidence({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut: false, coveredFrom: Infinity, live: true, linked: true })
  let answer: (o: SendNowOutcome) => void = () => {}
  const run = () => new Promise<SendNowOutcome>((resolve) => { answer = resolve })
  let rows: HeaderQueued[] = []
  const tail = () => <PendingTail paneKey="p" hostId="h" sessionId="s" entries={q.entries()} queued={rows} layout={layout} />
  const view = render(tail())
  const draw = () => view.rerender(tail())
  const list = async (next: HeaderQueued[]) => { rows = next; act(() => q.setHeaderQueue(next)); await flush(); draw() }
  const handed = async (text: string, stage?: string) => {
    let id = ''
    act(() => { id = q.enqueue(text) })
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS))
    if (stage) act(() => q.setStages({ [id]: { client_msg_id: id, stage, at: 1_003_000 } as Stage }))
    draw()
    return id
  }
  const press = async () => { act(() => q.sendNow(run)); await flush(); draw() }
  const reply = async (o: SendNowOutcome) => { await act(async () => { answer(o) }); await flush(); draw() }
  return { q, draw, list, handed, press, reply }
}

const marks = () => screen.queryAllByRole('img', { name: 'Send now' })
const emphasized = (el: HTMLElement) => el.className.includes('ring-accent') && within(el).queryByRole('img', { name: 'Send now' }) !== null

describe.each(['deck', 'chat'] as const)('%s: a message of the App', (layout) => {
  it('is emphasized at the press, through the request and after it; nothing changes before', async () => {
    const r = rig({ layout })
    await r.handed('one', 'entered')
    const plain = screen.getByTestId('queued-message').className
    expect(plain).not.toContain('ring-')
    expect(marks()).toHaveLength(0)
    await r.press() // `wait`: not on the queue yet
    expect(emphasized(screen.getByTestId('queued-message'))).toBe(true)
    const id = r.q.entries()[0].id
    act(() => r.q.setStages({ [id]: { client_msg_id: id, stage: 'queued', at: 1_004_000 } }))
    await flush(); r.draw()
    expect(r.q.entries()[0].rush).toBe('going')
    expect(emphasized(screen.getByTestId('queued-message'))).toBe(true)
    await r.reply({ kind: 'sent_now' })
    expect(r.q.entries()[0].rush).toBe('sent')
    expect(emphasized(screen.getByTestId('queued-message'))).toBe(true)
    expect(marks()).toHaveLength(1)
  })

  it('goes back to what it was when the request is refused', async () => {
    const r = rig({ layout })
    await r.handed('one', 'queued')
    const plain = screen.getByTestId('queued-message').className
    await r.press()
    expect(emphasized(screen.getByTestId('queued-message'))).toBe(true)
    await r.reply({ kind: 'refused', reason: 'input_not_empty' })
    expect(screen.getByTestId('queued-message').className).toBe(plain)
    expect(marks()).toHaveLength(0)
  })

  it('a row the terminal typed is emphasized too, a peer\'s is not', async () => {
    const r = rig({ layout })
    await r.list([row('typed there', 1_002_000), row('from a peer', 1_002_000, 'peer')])
    const [mine] = screen.getAllByTestId('header-queued')
    const plain = mine.className
    await r.press()
    const [a, b] = screen.getAllByTestId('header-queued')
    expect(plain).not.toContain('ring-')
    expect(emphasized(a)).toBe(true)
    expect(b.className).not.toContain('ring-')
    expect(marks()).toHaveLength(1)
  })
})

describe('rows', () => {
  it('a peer\'s row with the text and stamp of a marked one is not emphasized', async () => {
    const r = rig()
    await r.list([row('same', 1_002_000)])
    await r.press()
    await r.list([row('same', 1_002_000, 'peer'), row('same', 1_002_000)])
    const [peer, mine] = screen.getAllByTestId('header-queued')
    expect(peer.getAttribute('data-source')).toBe('peer')
    expect(emphasized(peer)).toBe(false)
    expect(emphasized(mine)).toBe(true)
  })

  it('of two with one text and stamp, one mark is one row', async () => {
    const r = rig()
    await r.list([row('twice ', 1_002_000)])
    await r.press()
    await r.list([row('twice ', 1_002_000), row('twice ', 1_002_000)])
    expect(screen.getAllByTestId('header-queued').map(emphasized)).toEqual([true, false])
  })

  it('of two with one text, the mark follows the stamp', async () => {
    const r = rig()
    await r.list([row('same', 1_002_000)])
    await r.press()
    await r.list([row('same', 1_001_000), row('same', 1_002_000)])
    expect(screen.getAllByTestId('header-queued').map(emphasized)).toEqual([false, true])
  })

  // #4575: an old daemon calls a peer's wrapper the person's when a preface line (or the escaped form) comes first
  describe.each(['<cross-session-message from="x">', '<\\cross-session-message from="x">'])('a peer\'s wrapper called the person\'s (%s)', (open) => {
    const wrapped = row(`Another session sent a message:\n${open}hi`, 1_002_000)

    it('is shown, without the mark', async () => {
      const r = rig()
      await r.handed('one', 'entered')
      await r.list([wrapped])
      await r.press()
      expect(screen.getByTestId('header-queued').textContent).toContain('Another session')
      expect(screen.getByTestId('header-queued').className).not.toContain('ring-')
      expect(marks()).toHaveLength(1)
    })

    it('does not keep an intent going once the person\'s own message was read', async () => {
      const r = rig()
      const id = await r.handed('one', 'entered')
      await r.list([wrapped])
      const run = vi.fn(() => new Promise<SendNowOutcome>(() => {}))
      act(() => r.q.sendNow(run))
      await flush()
      act(() => r.q.setStages({ [id]: { client_msg_id: id, stage: 'read', at: 1_004_000 } }))
      await flush()
      expect(run).not.toHaveBeenCalled()
    })
  })

  it('a host with no stages: the row that stands for a marked message is emphasized', async () => {
    const r = rig({ stagesHost: false })
    await r.handed('hi')
    await r.press()
    await r.list([row('hi', 1_002_000)])
    expect(screen.queryByTestId('queued-message')).toBeNull()
    expect(emphasized(screen.getByTestId('header-queued'))).toBe(true)
  })

  it('what is sent after the press is held and not emphasized', async () => {
    const r = rig()
    await r.handed('one', 'entered')
    await r.press()
    act(() => { r.q.enqueue('later') })
    r.draw()
    const [one, later] = screen.getAllByTestId('queued-message')
    expect(emphasized(one)).toBe(true)
    expect(later.className).not.toContain('ring-')
    expect(marks()).toHaveLength(1)
  })
})
