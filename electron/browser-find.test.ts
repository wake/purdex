import { describe, it, expect, vi, beforeEach } from 'vitest'
import { attachFind, closeFind, requestFind } from './browser-find'

function fakeContents() {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  let id = 0
  return {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, fn) }),
    emit: (event: string, ...args: unknown[]) => listeners.get(event)?.(...args),
    findInPage: vi.fn(() => ++id),
    stopFindInPage: vi.fn(),
    focus: vi.fn(),
    send: vi.fn(),
    isDestroyed: vi.fn(() => false),
  }
}

let wc: ReturnType<typeof fakeContents>
const changed = vi.fn()
const requested = vi.fn()
const found = (requestId: number, activeMatchOrdinal: number, matches: number, finalUpdate = true) =>
  wc.emit('found-in-page', {}, { requestId, activeMatchOrdinal, matches, finalUpdate })
const attach = () => attachFind(wc as never, { changed, requested })
const newSearch = () => (wc.findInPage.mock.calls.at(-1) as unknown as [string, { findNext: boolean }])[1].findNext

beforeEach(() => {
  vi.clearAllMocks()
  wc = fakeContents()
})

describe('find', () => {
  it('starts a new search for new text and moves within it for the same text', () => {
    const find = attach()
    find.find('a', true)
    find.find('a', false)
    find.find('ab', true)
    expect(wc.findInPage.mock.calls).toEqual([
      ['a', { forward: true, findNext: true }],
      ['a', { forward: false, findNext: false }],
      ['ab', { forward: true, findNext: true }],
    ])
  })

  it('reports each answer to the latest request, repeats included, and ignores older ones', () => {
    const find = attach()
    find.find('a', true)
    find.find('ab', true)
    found(1, 1, 9)
    expect(find.result).toBeNull()
    expect(changed).not.toHaveBeenCalled()
    found(2, 1, 3, false)
    expect(find.result).toEqual({ active: 1, matches: 3 })
    found(2, 0, 0) // the page changed under the search
    expect(find.result).toEqual({ active: 0, matches: 0 })
    expect(changed).toHaveBeenCalledTimes(2)
  })

  // Measured in Electron 41: a step right after a short text is not answered by itself, only the search it came on top of.
  it('takes the answer to the search a step came too soon after', () => {
    const find = attach()
    find.find('ab', true)
    find.find('ab', true)
    found(1, 1, 5)
    expect(find.result).toEqual({ active: 1, matches: 5 })
    found(2, 2, 5)
    expect(find.result).toEqual({ active: 2, matches: 5 })
  })

  it('drops the last answer as soon as the text changes, not when only the direction does', () => {
    const find = attach()
    find.find('a', true)
    found(1, 1, 2)
    changed.mockClear()
    find.find('a', false)
    expect(find.result).toEqual({ active: 1, matches: 2 })
    expect(changed).not.toHaveBeenCalled()
    find.find('ab', true)
    expect(find.result).toBeNull()
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an empty text', (f: ReturnType<typeof attach>) => f.find('', true), 'clearSelection'],
    ['close', (f: ReturnType<typeof attach>) => f.close(), 'keepSelection'],
  ])('%s stops the search, forgets it and reports at once', (_name, stop, action) => {
    const find = attach()
    find.find('a', true)
    found(1, 1, 2)
    changed.mockClear()
    stop(find)
    expect(wc.stopFindInPage.mock.calls).toEqual([[action]])
    expect(wc.findInPage).toHaveBeenCalledTimes(1)
    expect(find.result).toBeNull()
    expect(changed).toHaveBeenCalledTimes(1)
    found(1, 1, 2) // arrives late
    expect(find.result).toBeNull()
    expect(changed).toHaveBeenCalledTimes(1)
    find.find('a', true)
    expect(newSearch()).toBe(true)
  })

  it('does nothing once the view is destroyed', () => {
    const find = attach()
    wc.isDestroyed.mockReturnValue(true)
    wc.findInPage.mockImplementation(() => { throw new Error('destroyed') })
    wc.stopFindInPage.mockImplementation(() => { throw new Error('destroyed') })
    expect(() => { find.find('a', true); find.find('', true); find.close() }).not.toThrow()
  })
})

describe('Cmd-F', () => {
  const press = (input: object) => {
    const event = { preventDefault: vi.fn() }
    wc.emit('before-input-event', event, { type: 'keyDown', meta: true, control: false, alt: false, shift: false, key: 'f', code: 'KeyF', ...input })
    return [event.preventDefault.mock.calls.length, requested.mock.calls.length]
  }

  it.each([
    ['Cmd-F', {}],
    ['a non-Latin layout', { key: 'ㄑ' }],
    ['a layout with f elsewhere', { code: 'KeyY' }],
  ])('takes %s', (_name, input) => {
    attach()
    expect(press(input)).toEqual([1, 1])
  })

  it.each([
    ['keyUp', { type: 'keyUp' }],
    ['no Cmd', { meta: false }],
    ['Ctrl too', { control: true }],
    ['Alt too', { alt: true }],
    ['Shift too', { shift: true }],
    ['another key', { key: 'g', code: 'KeyG' }],
  ])('leaves %s to the page', (_name, input) => {
    attach()
    expect(press(input)).toEqual([0, 0])
  })

  it('is not listened for without a requested callback', () => {
    attachFind(wc as never, { changed })
    expect(wc.on.mock.calls.map((c) => c[0])).toEqual(['found-in-page'])
  })
})

describe('Cmd-G in the page', () => {
  const press = (input: object = {}) => {
    const event = { preventDefault: vi.fn() }
    wc.emit('before-input-event', event, { type: 'keyDown', meta: true, control: false, alt: false, shift: false, key: 'g', code: 'KeyG', ...input })
    return event.preventDefault.mock.calls.length
  }

  it.each([
    ['Cmd-G', {}, true],
    ['Shift-Cmd-G', { shift: true, key: 'G' }, false],
    ['a non-Latin layout', { key: 'ㄕ' }, true],
  ])('%s moves within the search', (_name, input, forward) => {
    attach().find('a', true)
    expect(press(input)).toBe(1)
    expect(wc.findInPage.mock.calls.slice(1)).toEqual([['a', { forward, findNext: false }]])
    expect(requested).not.toHaveBeenCalled()
  })

  it('is the page\'s with no search, before one and after it', () => {
    const find = attach()
    expect(press()).toBe(0)
    find.find('a', true)
    find.close()
    expect(press()).toBe(0)
    expect(wc.findInPage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['keyUp', { type: 'keyUp' }],
    ['no Cmd', { meta: false }],
    ['Ctrl too', { control: true }],
    ['Alt too', { alt: true }],
    ['the key of another letter in that place (Dvorak)', { key: 'i' }],
    ['an accented one (Turkish F)', { key: 'ü' }],
    ['a key an input method is composing with', { key: 'Process', isComposing: true }],
  ])('leaves %s to the page', (_name, input) => {
    attach().find('a', true)
    expect(press(input)).toBe(0)
    expect(wc.findInPage).toHaveBeenCalledTimes(1)
  })
})

const fakeWin = () => {
  const page = fakeContents()
  return { webContents: page, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) }
}

describe('requestFind', () => {
  it('focuses the window page before asking it', () => {
    const win = fakeWin()
    requestFind(win as never, 'p1')
    expect(win.webContents.send.mock.calls).toEqual([['browser-view:find-requested', 'p1']])
    expect(win.webContents.focus.mock.invocationCallOrder[0]).toBeLessThan(win.webContents.send.mock.invocationCallOrder[0])
  })

  it.each(['window', 'webContents'] as const)('does nothing once the %s is destroyed', (what) => {
    const win = fakeWin()
    ;(what === 'window' ? win : win.webContents).isDestroyed.mockReturnValue(true)
    requestFind(win as never, 'p1')
    expect(win.webContents.send).not.toHaveBeenCalled()
    expect(win.webContents.focus).not.toHaveBeenCalled()
  })
})

describe('closeFind', () => {
  const entry = () => ({
    state: 'active' as string,
    error: null as object | null,
    window: fakeWin(),
    view: { webContents: wc },
    find: { close: vi.fn() },
  })
  type Entry = ReturnType<typeof entry>

  it('closes the search, then gives the page the keyboard back', () => {
    const e = entry()
    closeFind(e as never)
    expect(e.find.close).toHaveBeenCalled()
    expect(wc.focus).toHaveBeenCalled()
    expect(e.find.close.mock.invocationCallOrder[0]).toBeLessThan(wc.focus.mock.invocationCallOrder[0])
  })

  it.each<[string, (e: Entry) => void]>([
    ['the view is in the background', (e) => { e.state = 'background' }],
    ['the error page is up', (e) => { e.error = { code: -102 } }],
    ['the window is destroyed', (e) => { e.window.isDestroyed.mockReturnValue(true) }],
    ['the view is destroyed', () => { wc.isDestroyed.mockReturnValue(true) }],
    ['the window has no focus', (e) => { e.window.isFocused.mockReturnValue(false) }],
  ])('leaves focus alone when %s', (_name, arrange) => {
    const e = entry()
    arrange(e)
    closeFind(e as never)
    expect(e.find.close).toHaveBeenCalled()
    expect(wc.focus).not.toHaveBeenCalled()
  })
})
