// The view preload's pick overlay; it lives in electron/, and only this side has a DOM to run it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { installPicker } from '../../../../electron/browser-pick-overlay'

// All stubbed before the module takes them off the prototypes. No dispatched event can be trusted,
// so the window listeners are recorded here and called with fakes.
const h = vi.hoisted(() => {
  const state = { under: null as Element | null, broken: false, noPopover: false, lookups: 0 }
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
  // Topmost first, as the browser answers: the overlay and its box are over the page.
  Document.prototype.elementsFromPoint = function (this: Document) {
    state.lookups++
    const layer = this.querySelector('[popover]')
    return [layer?.firstElementChild, layer, state.under].filter(Boolean) as Element[]
  }
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return (this.id === 'save' ? { left: 1, top: 2, width: 30, height: 40 } : { left: 0, top: 0, width: 0, height: 0 }) as DOMRect
  }
  HTMLElement.prototype.showPopover = function () { if (state.noPopover) throw new Error('no popover') }
  Element.prototype.checkVisibility = () => { if (state.broken) throw new Error('secret of the page'); return true }
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', { configurable: true, get: () => false })
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  return { state, listeners }
})

const SWALLOWED = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu']
const send = vi.fn()
const picker = installPicker(send)
// What was registered by then, before any start().
const atInstall = SWALLOWED.map((type) => h.listeners.get(type)?.capture)

function fire(type: string, props: Record<string, unknown> = {}) {
  const preventDefault = vi.fn()
  const stopImmediatePropagation = vi.fn()
  h.listeners.get(type)?.fn({
    type, isTrusted: true, isPrimary: true, button: 0, detail: 1, clientX: 5, clientY: 6,
    preventDefault, stopImmediatePropagation, ...props,
  })
  return [preventDefault.mock.calls.length, stopImmediatePropagation.mock.calls.length]
}
const click = (down: Record<string, unknown> = {}, up: Record<string, unknown> = {}) => {
  fire('pointerdown', down)
  return fire('click', up)
}
const layer = () => document.querySelector<HTMLElement>('[popover]')
const box = () => layer()!.firstElementChild as HTMLElement
const SWALLOW = [1, 1]
const PASS = [0, 0]

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  Object.assign(h.state, { broken: false, noPopover: false, lookups: 0 })
  document.body.innerHTML = '<a href="/x"><button id="save">Save</button></a>'
  h.state.under = document.querySelector('button')
})
afterEach(() => {
  picker.stop()
  vi.useRealTimers()
})

describe('listeners', () => {
  it('are on window in the capture phase from the moment the preload runs', () => {
    expect(atInstall).toEqual(SWALLOWED.map(() => true))
  })

  it('leave every event alone while not picking', () => {
    for (const type of SWALLOWED) expect(fire(type)).toEqual(PASS)
    expect(send).not.toHaveBeenCalled()
  })

  it('are added again on start, as the same functions: document.open() removes them', () => {
    const before = h.listeners.get('click')!.fn
    h.listeners.delete('click')
    picker.start(1)
    expect(h.listeners.get('click')?.fn).toBe(before)
  })
})

describe('overlay', () => {
  it('is a shown popover over the page, and stop() leaves no overlay and no timer', () => {
    picker.start(1)
    expect(layer()!.getAttribute('popover')).toBe('manual')
    expect(layer()!.style.cursor).toBe('crosshair')
    expect(box().style.pointerEvents).toBe('none')
    picker.stop()
    expect(layer()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('frames what is under the pointer, once a frame, and again on scroll', () => {
    picker.start(1)
    for (let i = 0; i < 3; i++) fire('pointermove')
    vi.advanceTimersToNextFrame()
    expect(h.state.lookups).toBe(1)
    expect(box().style).toMatchObject({ display: 'block', left: '1px', top: '2px', width: '30px', height: '40px' })
    h.state.under = null
    fire('scroll')
    vi.advanceTimersToNextFrame()
    expect(h.state.lookups).toBe(2)
    expect(box().style.display).toBe('none')
  })

  it.each([['removed', () => layer()!.remove()], ['taken with the whole document', () => document.documentElement.replaceChildren()]])(
    'ends the pick with null, once, when the overlay is %s',
    (_how, gone) => {
      picker.start(4)
      gone()
      vi.advanceTimersByTime(1000)
      expect(send.mock.calls).toEqual([[4, null]])
      expect(click()).toEqual(PASS)
      expect(vi.getTimerCount()).toBe(0)
      document.documentElement.append(document.createElement('body'))
    })
})

describe('picking', () => {
  it.each(SWALLOWED)('swallows a trusted %s', (type) => {
    picker.start(1)
    expect(fire(type)).toEqual(SWALLOW)
  })

  it.each(SWALLOWED)('neither swallows nor counts a synthetic %s', (type) => {
    picker.start(1)
    expect(fire(type, { isTrusted: false })).toEqual(PASS)
    expect(send).not.toHaveBeenCalled()
  })

  it('sends what was clicked with the id of this pick, then stops', () => {
    picker.start(7)
    expect(click()).toEqual(SWALLOW)
    expect(send.mock.calls).toEqual([[7, expect.objectContaining({ tag: 'button', selector: '#save', text: 'Save' })]])
    expect(layer()).toBeNull()
    expect(click()).toEqual(PASS)
  })

  it('reads with the overlay gone, so it is not counted among the page elements', () => {
    document.body.innerHTML = '<div>x</div>'
    h.state.under = document.querySelector('div')
    picker.start(1)
    click()
    expect(send.mock.calls[0][1].selector).toBe('div')
  })

  it.each([
    ['a click with no pointerdown', () => fire('click')],
    ['a pointerdown from before this pick', () => { picker.start(1); fire('pointerdown'); picker.start(2); return fire('click') }],
    ['a keyboard click (detail 0)', () => click({}, { detail: 0 })],
    ['a right button press', () => click({ button: 2 })],
    ['a second finger', () => click({ isPrimary: false })],
    ['a click of another button', () => click({}, { button: 1 })],
    ['a synthetic pointerdown', () => click({ isTrusted: false })],
  ])('swallows but does not take %s', (_what, run) => {
    picker.start(2)
    expect(run()).toEqual(SWALLOW)
    expect(send).not.toHaveBeenCalled()
    expect(layer()).not.toBeNull()
  })

  it('does not take a synthetic click after a real pointerdown', () => {
    picker.start(1)
    click({}, { isTrusted: false })
    expect(send).not.toHaveBeenCalled()
  })

  it('sends nothing when there is no element there, and goes on', () => {
    picker.start(1)
    h.state.under = null
    click()
    expect(send).not.toHaveBeenCalled()
    expect(layer()).not.toBeNull()
  })

  it('ends with null, and logs nothing, when reading throws', () => {
    const logs = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k))
    picker.start(3)
    h.state.broken = true
    click()
    expect(send.mock.calls).toEqual([[3, null]])
    expect(layer()).toBeNull()
    for (const log of logs) expect(log).not.toHaveBeenCalled()
  })

  it('ends with null when the overlay cannot be shown', () => {
    h.state.noPopover = true
    picker.start(3)
    expect(send.mock.calls).toEqual([[3, null]])
    expect(layer()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('works on a page whose names shadow the properties of document', () => {
    const names = ['documentElement', 'createElement', 'elementsFromPoint']
    for (const name of names) Object.defineProperty(document, name, { configurable: true, value: null })
    try {
      picker.start(1)
      click()
    } finally {
      for (const name of names) delete (document as unknown as Record<string, unknown>)[name]
    }
    expect(send.mock.calls).toEqual([[1, expect.objectContaining({ tag: 'button' })]])
  })
})
