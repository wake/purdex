import { describe, it, expect, vi, beforeEach } from 'vitest'
import { attachPick } from './browser-pick'

const ELEMENT = { tag: 'b', selector: 'b', name: '', text: 'secret', width: 1, height: 1, outline: ['<b>'], truncated: false }
const listeners = new Map<string, (...a: unknown[]) => void>()
const wc = {
  mainFrame: {},
  send: vi.fn(), focus: vi.fn(), getZoomFactor: () => 2, isDestroyed: () => false,
  on: (event: string, fn: (...a: unknown[]) => void) => listeners.set(event, fn),
}
let allowed = true
const changed = vi.fn()
const attach = () => attachPick(wc as never, { canStart: () => allowed, changed, origin: () => ({ x: 100, y: 200 }) })
const started = () => {
  const pick = attach()
  pick.start()
  return pick
}
const answer = (pick: ReturnType<typeof attach>, data: unknown, frame: unknown = wc.mainFrame) => pick.take(frame as never, data)
const mouse = (type: string, props: Record<string, unknown> = {}) => {
  const preventDefault = vi.fn()
  // x and y are the sub-frame's, and must not be used.
  listeners.get('before-mouse-event')!({ preventDefault }, { type, button: 'left', x: 1, y: 1, globalX: 140, globalY: 260, ...props })
  return preventDefault.mock.calls.length > 0
}
const click = () => [mouse('mouseDown'), mouse('mouseUp')]
const key = (input: Record<string, unknown>) => {
  const preventDefault = vi.fn()
  listeners.get('before-input-event')!({ preventDefault }, { type: 'keyDown', key: 'Escape', ...input })
  return preventDefault.mock.calls.length > 0
}

beforeEach(() => { vi.clearAllMocks(); allowed = true })

describe('attachPick', () => {
  it('starts once, with a new id each time, and gives the view the keyboard', () => {
    const pick = started()
    expect(pick.start()).toBe(true)
    pick.stop()
    pick.stop()
    pick.start()
    expect(wc.send.mock.calls).toEqual([['browser-view:pick-start', 1], ['browser-view:pick-stop'], ['browser-view:pick-start', 2]])
    expect(wc.focus).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('does not start on a page that cannot be picked from, and recheck ends one that became so', () => {
    allowed = false
    expect(attach().start()).toBe(false)
    expect(wc.send).not.toHaveBeenCalled()
    allowed = true
    const pick = started()
    pick.recheck()
    expect(pick.active).toBe(true)
    allowed = false
    pick.recheck()
    expect(pick.active).toBe(false)
  })

  it('takes the first answer of this pick from the main frame', () => {
    const pick = started()
    click()
    expect(answer(pick, { id: 1, picked: ELEMENT })).toEqual(ELEMENT)
    expect(pick.active).toBe(false)
    expect(answer(pick, { id: 1, picked: ELEMENT })).toBeNull()
  })

  it.each([
    ['a sub-frame', { id: 1, picked: ELEMENT }, {}],
    ['no frame', { id: 1, picked: ELEMENT }, null],
    ['another id', { id: 2, picked: ELEMENT }, wc.mainFrame],
    ['a string id', { id: '1', picked: ELEMENT }, wc.mainFrame],
    ['no envelope', null, wc.mainFrame],
  ])('ignores %s and stays on', (_what, data, frame) => {
    const pick = started()
    click()
    expect(answer(pick, data, frame)).toBeNull()
    expect(pick.active).toBe(true)
  })

  it('refuses an answer from before a cancel, and one after it', () => {
    const pick = started()
    click()
    pick.stop()
    expect(answer(pick, { id: 1, picked: ELEMENT })).toBeNull()
    pick.start()
    click()
    expect(answer(pick, { id: 1, picked: ELEMENT })).toBeNull()
    expect(pick.active).toBe(true)
  })

  it('ends on the page saying so, and on a misshaped result, which logs one fixed line', () => {
    const log = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    const pick = started()
    expect(answer(pick, { id: 1, picked: null })).toBeNull()
    expect(pick.active).toBe(false)
    pick.start()
    click()
    expect(answer(pick, { id: 2, picked: { ...ELEMENT, width: 'secret' } })).toBeNull()
    expect(pick.active).toBe(false)
    expect(log.flatMap((spy) => spy.mock.calls)).toEqual([['[browser-view] pick result refused']])
    vi.restoreAllMocks()
  })

  it('takes no answer the user did not click for', () => {
    const pick = started()
    mouse('mouseMove')
    mouse('mouseUp')
    mouse('mouseDown', { button: 'right' })
    mouse('mouseUp', { button: 'right' })
    mouse('mouseDown')
    mouse('mouseUp', { button: 'right' })
    expect(answer(pick, { id: 1, picked: ELEMENT })).toBeNull()
    expect(pick.active).toBe(true)
    pick.stop()
    pick.start()
    // Pressed before this pick.
    mouse('mouseUp')
    expect(answer(pick, { id: 2, picked: ELEMENT })).toBeNull()
  })

  it('keeps the mouse from the page while picking, but for the wheel, and says where it is in the page\'s pixels', () => {
    const pick = attach()
    expect([mouse('mouseMove'), ...click()]).toEqual([false, false, false])
    pick.start()
    wc.send.mockClear()
    expect([mouse('mouseMove'), ...click(), mouse('contextMenu', { button: 'right' })]).toEqual([true, true, true, true])
    expect(mouse('mouseWheel')).toBe(false)
    expect(wc.send.mock.calls).toEqual([['browser-view:pick-move', 20, 30], ['browser-view:pick-at', 20, 30]])
    // The first click is the one.
    click()
    expect(wc.send).toHaveBeenCalledTimes(2)
  })

  it('keeps the second half of a double click from the page, and then lets it have its clicks', () => {
    vi.useFakeTimers()
    const pick = started()
    click()
    answer(pick, { id: 1, picked: ELEMENT })
    vi.advanceTimersByTime(499)
    expect([mouse('mouseMove'), mouse('mouseDown', { button: 'right' }), ...click()]).toEqual([false, false, true, true])
    vi.advanceTimersByTime(1)
    expect(click()).toEqual([false, false])
    vi.useRealTimers()
  })

  it.each([
    ['a cancel, as on going to the background', (pick) => pick.stop()],
    ['Escape', () => key({})],
    ['a navigation', () => listeners.get('did-start-navigation')!({ isMainFrame: true, isSameDocument: false })],
    ['another document arriving', () => listeners.get('did-navigate')!()],
    ['the page\'s process dying', () => listeners.get('render-process-gone')!()],
    ['the box being taken away', (pick) => answer(pick, { id: 1, picked: null })],
    ['the page no longer being one to pick from', (pick) => { allowed = false; pick.recheck() }],
  ] as [string, (pick: ReturnType<typeof attach>) => void][])('gives the page its mouse back at once after %s', (_what, end) => {
    const pick = started()
    // The page was asked already, and its answer is not in.
    expect(click()).toEqual([true, true])
    end(pick)
    expect(pick.active).toBe(false)
    expect([mouse('mouseMove'), ...click(), mouse('contextMenu')]).toEqual([false, false, false, false])
  })

  it('ends when the page does not answer the click, and takes no answer after that', () => {
    vi.useFakeTimers()
    const pick = started()
    vi.advanceTimersByTime(60_000)
    click()
    vi.advanceTimersByTime(1999)
    expect(pick.active).toBe(true)
    vi.advanceTimersByTime(1)
    expect(pick.active).toBe(false)
    expect(answer(pick, { id: 1, picked: ELEMENT })).toBeNull()
    expect(click()).toEqual([false, false])
    // An answered click leaves nothing that could end the next pick.
    pick.start()
    click()
    answer(pick, { id: 2, picked: ELEMENT })
    pick.start()
    vi.advanceTimersByTime(5000)
    expect(pick.active).toBe(true)
    vi.useRealTimers()
  })

  it.each(['Enter', ' '])('keeps %j from the button that has the focus, and stays on', (k) => {
    const pick = started()
    expect(key({ key: k })).toBe(true)
    expect(pick.active).toBe(true)
  })

  it('takes Escape only while picking, and only unmodified', () => {
    const pick = attach()
    expect(key({})).toBe(false)
    pick.start()
    for (const input of [{ meta: true }, { shift: true }, { control: true }, { alt: true }, { type: 'keyUp' }, { key: 'a' }]) {
      expect(key(input)).toBe(false)
    }
    expect(key({})).toBe(true)
    expect(pick.active).toBe(false)
  })

  it.each([
    ['a navigation', 'did-start-navigation', { isMainFrame: true, isSameDocument: false }, false],
    ['a move within the document', 'did-start-navigation', { isMainFrame: true, isSameDocument: true }, true],
    ["a sub-frame's navigation", 'did-start-navigation', { isMainFrame: false, isSameDocument: false }, true],
    ['another document arriving', 'did-navigate', {}, false],
    ['the process dying', 'render-process-gone', {}, false],
  ])('after %s is on: %o', (_what, event, details, active) => {
    const pick = started()
    listeners.get(event)?.(details)
    expect(pick.active).toBe(active)
  })
})
