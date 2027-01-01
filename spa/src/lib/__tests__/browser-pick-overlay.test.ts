// The view preload's pick overlay; it lives in electron/, and only this side has a DOM to run it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { installPicker } from '../../../../electron/browser-pick-overlay'

// Stubbed before the module reads the prototypes. Listeners are recorded, to be called by hand.
const h = vi.hoisted(() => {
  const state = { under: null as Element | null, cover: null as Element | null, broken: false, noPopover: false, open: true, lookups: 0 }
  const listeners = new Map<string, { fn: (e: unknown) => void; capture: unknown }>()
  // The test environment's `window` is Node's global, which jsdom's own methods refuse.
  vi.stubGlobal('window', (globalThis as unknown as { jsdom: { window: Window } }).jsdom.window)
  const add = EventTarget.prototype.addEventListener
  EventTarget.prototype.addEventListener = function (this: EventTarget, type, fn, capture) {
    if (this === window) {
      // The first only: the environment adds listeners of its own later.
      if (!listeners.has(type)) listeners.set(type, { fn: fn as (e: unknown) => void, capture })
    }
    add.call(this, type, fn, capture)
  }
  // Topmost first, as the browser answers: the box is over the page.
  Document.prototype.elementsFromPoint = function (this: Document) {
    state.lookups++
    return [this.querySelector('[popover]'), state.cover, state.under].filter(Boolean) as Element[]
  }
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return (this.id === 'save' ? { left: 1, top: 2, width: 30, height: 40 } : { left: 0, top: 0, width: 0, height: 0 }) as DOMRect
  }
  HTMLElement.prototype.showPopover = function () { if (state.noPopover) throw new Error('no popover') }
  const { matches } = Element.prototype
  Element.prototype.matches = function (this: Element, s: string) { return s === ':popover-open' ? this.isConnected && state.open : matches.call(this, s) }
  Element.prototype.checkVisibility = function () { if (state.broken) throw new Error('secret of the page'); return this !== state.cover && (this as HTMLElement).style.opacity !== '0' }
  Range.prototype.getClientRects = () => [{}] as unknown as DOMRectList
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', { configurable: true, get: () => false })
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  return { state, listeners }
})

const send = vi.fn()
const picker = installPicker(send)
const box = () => document.querySelector<HTMLElement>('[popover]')

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  Object.assign(h.state, { cover: null, broken: false, noPopover: false, open: true, lookups: 0 })
  document.body.innerHTML = '<a href="/x"><button id="save">Save</button></a>'
  h.state.under = document.querySelector('button')
})
afterEach(() => {
  picker.stop()
  vi.useRealTimers()
})

describe('the box', () => {
  it('is a shown popover the mouse goes through, and stop() leaves no box and no timer', () => {
    picker.start(1)
    expect(box()!.getAttribute('popover')).toBe('manual')
    expect(box()!.style.pointerEvents).toBe('none')
    picker.stop()
    expect(box()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('frames what is under the pointer, once a frame, and again on scroll', () => {
    picker.start(1)
    for (let i = 0; i < 3; i++) picker.move(5, 6)
    vi.advanceTimersToNextFrame()
    expect(h.state.lookups).toBe(1)
    expect(box()!.style).toMatchObject({ display: 'block', left: '1px', top: '2px', width: '30px', height: '40px' })
    h.state.under = null
    h.listeners.get('scroll')!.fn({})
    vi.advanceTimersToNextFrame()
    expect(h.state.lookups).toBe(2)
    expect(box()!.style.display).toBe('none')
  })

  it('follows what the page puts under a pointer at rest', () => {
    picker.start(1)
    picker.move(5, 6)
    vi.advanceTimersToNextFrame()
    h.state.under = document.querySelector('a')
    box()!.style.setProperty('opacity', '0', 'important')
    vi.advanceTimersByTime(300)
    expect(box()!.style).toMatchObject({ width: '0px', opacity: '1' })
  })

  it.each([['removed', () => box()!.remove()], ['hidden by the page', () => { h.state.open = false }], ['taken with the whole document', () => document.documentElement.replaceChildren()]])(
    'ends the pick with null, once, when it is %s',
    (_how, gone) => {
      picker.start(4)
      gone()
      vi.advanceTimersByTime(1000)
      // Without waiting for a click.
      expect(send).toHaveBeenCalledTimes(1)
      picker.pick(5, 6)
      expect(send.mock.calls).toEqual([[4, null]])
      expect(vi.getTimerCount()).toBe(0)
      document.documentElement.append(document.createElement('body'))
    })
})

describe('picking', () => {
  // The only div of the page: read with the box still in, "div" would not be unique.
  it('sends what is there with the id of this pick, then stops', () => {
    document.body.innerHTML = '<div>Save</div>'
    h.state.under = document.querySelector('div')
    picker.start(7)
    picker.pick(5, 6)
    picker.pick(5, 6)
    expect(send.mock.calls).toEqual([[7, expect.objectContaining({ tag: 'div', selector: 'div', text: 'Save' })]])
    expect(box()).toBeNull()
  })

  it.each([
    ['reading throws', () => { picker.start(3); h.state.broken = true; picker.pick(5, 6) }],
    ['the box went just before the click', () => { picker.start(3); box()!.remove(); picker.pick(5, 6) }],
    ['the box was made transparent just before the click', () => { picker.start(3); box()!.style.setProperty('opacity', '0', 'important'); picker.pick(5, 6) }],
    ['there is no element', () => { picker.start(3); h.state.under = null; picker.pick(5, 6) }],
    ['the box cannot be shown', () => { h.state.noPopover = true; picker.start(3) }],
    ['the box cannot be made, as in an SVG document', () => {
      const style = vi.spyOn(HTMLElement.prototype, 'style', 'get').mockReturnValue(undefined as never)
      picker.start(3)
      style.mockRestore()
    }],
  ])('ends with null, and logs nothing, when %s', (_what, run) => {
    const logs = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k))
    run()
    expect(send.mock.calls).toEqual([[3, null]])
    expect(box()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  })

  it('takes what is seen under a transparent cover', () => {
    h.state.cover = document.querySelector('a')
    picker.start(1)
    picker.pick(5, 6)
    expect(send.mock.calls[0][1]).toMatchObject({ tag: 'button' })
  })

  it('works on a page whose names shadow the properties of document', () => {
    const names = ['documentElement', 'createElement', 'elementsFromPoint']
    for (const name of names) Object.defineProperty(document, name, { configurable: true, value: null })
    try {
      picker.start(1)
      picker.pick(5, 6)
    } finally {
      for (const name of names) delete (document as unknown as Record<string, unknown>)[name]
    }
    expect(send.mock.calls).toEqual([[1, expect.objectContaining({ tag: 'button' })]])
  })
})
