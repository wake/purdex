// The page side of picking an element, in the view preload's isolated world. Only for that preload, like the reader.
import { readElement, visible } from './browser-pick-read'
import type { PickedElement } from './browser-pick-result'

// The mouse events a page could act on.
const SWALLOWED = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu']
const CHECK_MS = 200
/** The second half of a double click comes after the pick: it must not press the page's button. */
const QUIET_MS = 500

// Taken once, off the prototypes: a named form or image shadows properties of document and window.
function getter<T>(proto: object, key: string): (of: object) => T {
  const get = Object.getOwnPropertyDescriptor(proto, key)!.get!
  return (of) => get.call(of) as T
}
const documentElement = getter<Element>(Document.prototype, 'documentElement')
// One overload only: `.call` on the whole of them takes the last one, Electron's <webview>.
const createElement = Document.prototype.createElement as (this: Document, tag: string) => HTMLElement
const { elementsFromPoint } = Document.prototype
const { append, remove, matches, getBoundingClientRect } = Element.prototype
const { showPopover } = HTMLElement.prototype
const { addEventListener } = EventTarget.prototype

// Through el.style, as the page's CSP can refuse a <style>; important, as the page's own rules may be.
const dress = (el: HTMLElement, style: Record<string, string>) => {
  for (const [name, value] of Object.entries(style)) el.style.setProperty(name, value, 'important')
}
const div = (style: Record<string, string>): HTMLDivElement => {
  const el = createElement.call(document, 'div') as HTMLDivElement
  dress(el, { position: 'fixed', margin: '0', padding: '0', opacity: '1', visibility: 'visible', ...style })
  return el
}

/** Registers the dormant listeners; call once when the preload runs. `send` gets null when the page's side ends a pick. */
export function installPicker(send: (id: number, picked: PickedElement | null) => void): { start(id: number): void; stop(): void } {
  let pick: { id: number; layer: HTMLDivElement; box: HTMLDivElement; timer: ReturnType<typeof setInterval> } | null = null
  let pressed = false
  let pointer: { x: number; y: number } | null = null
  let frame = 0
  let quietUntil = 0

  const stop = () => {
    if (!pick) return
    clearInterval(pick.timer)
    cancelAnimationFrame(frame)
    remove.call(pick.layer)
    pick = pointer = null
    pressed = false
    frame = 0
  }
  const end = (picked: PickedElement | null) => {
    if (!pick) return
    const { id } = pick
    stop()
    send(id, picked)
  }
  /** Runs `read`; a page that makes it throw ends the pick. Nothing of the error is logged: it can quote the page. */
  const guarded = (read: () => void) => {
    try {
      read()
    } catch {
      end(null)
    }
  }
  // Something transparent laid over a button is not what the user is pointing at.
  const under = (x: number, y: number): Element | undefined =>
    elementsFromPoint.call(document, x, y).find((el) => el !== pick?.layer && el !== pick?.box && visible(el))

  const draw = () => guarded(() => {
    frame = 0
    if (!pick || !pointer) return
    const el = under(pointer.x, pointer.y)
    dress(pick.box, { display: el ? 'block' : 'none' })
    if (!el) return
    const { left, top, width, height } = getBoundingClientRect.call(el)
    dress(pick.box, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
  })
  const redraw = () => {
    if (pick && pointer) frame ||= requestAnimationFrame(draw)
  }
  const move = (e: PointerEvent) => {
    if (!pick || !e.isTrusted) return
    pointer = { x: e.clientX, y: e.clientY }
    redraw()
  }

  const swallow = (e: PointerEvent) => {
    if (!e.isTrusted || (!pick && !(e.timeStamp < quietUntil))) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (!pick) return
    if (e.type === 'pointerdown') pressed ||= e.isPrimary && e.button === 0
    // detail 0: Enter or Space on a focused button, not a click on the page.
    else if (e.type === 'click' && pressed && e.button === 0 && e.detail > 0) {
      guarded(() => {
        const el = under(e.clientX, e.clientY)
        if (!el) return
        quietUntil = e.timeStamp + QUIET_MS
        // Gone before reading, or the overlay counts among the page's elements.
        remove.call(pick!.layer)
        end(readElement(el))
      })
    }
  }

  // The same functions every time, so adding them again is a no-op unless document.open() removed them.
  const listen = () => {
    const add = (type: string, fn: (e: PointerEvent) => void) => addEventListener.call(window, type, fn as EventListener, true)
    for (const type of SWALLOWED) add(type, swallow)
    add('pointermove', move)
    add('scroll', redraw)
  }
  listen()

  return {
    stop,
    start(id) {
      stop()
      listen()
      quietUntil = 0
      const layer = div({
        display: 'block', inset: '0', width: '100vw', height: '100vh', 'max-width': 'none', 'max-height': 'none',
        border: '0', background: 'transparent', cursor: 'crosshair', 'pointer-events': 'auto', transform: 'none',
      })
      const box = div({
        display: 'none', 'box-sizing': 'border-box', 'pointer-events': 'none', border: '2px solid #3b82f6', background: 'rgba(59, 130, 246, 0.15)',
      })
      // A popover goes to the top layer, above the page's own.
      layer.setAttribute('popover', 'manual')
      const timer = setInterval(() => {
        // Also when the page cancelled its showing, or hid it again.
        if (!matches.call(layer, ':popover-open')) end(null)
      }, CHECK_MS)
      pick = { id, layer, box, timer }
      guarded(() => {
        append.call(layer, box)
        append.call(documentElement(document), layer)
        showPopover.call(layer)
      })
    },
  }
}
