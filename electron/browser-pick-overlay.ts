// The page side of picking an element, in the view preload's isolated world. Only for that preload, like the reader.
import { readElement } from './browser-pick-read'
import type { PickedElement } from './browser-pick-result'

// The mouse events a page could act on.
const SWALLOWED = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu']
const CHECK_MS = 200

// Taken once, off the prototypes: a named form or image shadows properties of document and window.
function getter<T>(proto: object, key: string): (of: object) => T {
  const get = Object.getOwnPropertyDescriptor(proto, key)!.get!
  return (of) => get.call(of) as T
}
const documentElement = getter<Element>(Document.prototype, 'documentElement')
const isConnected = getter<boolean>(Node.prototype, 'isConnected')
// One overload only: `.call` on the whole of them takes the last one, Electron's <webview>.
const createElement = Document.prototype.createElement as (this: Document, tag: string) => HTMLElement
const { elementsFromPoint } = Document.prototype
const { append, remove, getBoundingClientRect } = Element.prototype
const { showPopover } = HTMLElement.prototype
const { addEventListener } = EventTarget.prototype

const div = (style: Partial<CSSStyleDeclaration>): HTMLDivElement => {
  const el = createElement.call(document, 'div') as HTMLDivElement
  // Through el.style: the page's CSP can refuse a <style>.
  Object.assign(el.style, { position: 'fixed', margin: '0', padding: '0', ...style })
  return el
}

/** Registers the dormant listeners; call once when the preload runs. `send` gets null when the page's side ends a pick. */
export function installPicker(send: (id: number, picked: PickedElement | null) => void): { start(id: number): void; stop(): void } {
  let pick: { id: number; layer: HTMLDivElement; box: HTMLDivElement; timer: ReturnType<typeof setInterval> } | null = null
  let pressed = false
  let pointer: { x: number; y: number } | null = null
  let frame = 0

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
  const under = (x: number, y: number): Element | undefined =>
    elementsFromPoint.call(document, x, y).find((el) => el !== pick?.layer && el !== pick?.box)

  const draw = () => guarded(() => {
    frame = 0
    if (!pick || !pointer) return
    const el = under(pointer.x, pointer.y)
    pick.box.style.display = el ? 'block' : 'none'
    if (!el) return
    const { left, top, width, height } = getBoundingClientRect.call(el)
    Object.assign(pick.box.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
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
    if (!pick || !e.isTrusted) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (e.type === 'pointerdown') pressed ||= e.isPrimary && e.button === 0
    // detail 0: Enter or Space on a focused button, not a click on the page.
    else if (e.type === 'click' && pressed && e.button === 0 && e.detail > 0) {
      guarded(() => {
        const el = under(e.clientX, e.clientY)
        if (!el) return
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
      const layer = div({
        inset: '0', width: '100vw', height: '100vh', border: '0', background: 'transparent', cursor: 'crosshair', zIndex: '2147483647',
      })
      const box = div({
        display: 'none', boxSizing: 'border-box', pointerEvents: 'none', border: '2px solid #3b82f6', background: 'rgba(59, 130, 246, 0.15)',
      })
      // A popover goes to the top layer, above the page's own.
      layer.setAttribute('popover', 'manual')
      const timer = setInterval(() => {
        if (!isConnected(layer)) end(null)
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
