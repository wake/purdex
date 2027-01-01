// The page side of picking an element, in the view preload's isolated world. Only for that preload, like the reader.
import { readElement, visible } from './browser-pick-read'
import type { PickedElement } from './browser-pick-result'

const CHECK_MS = 200

// Taken once, off the prototypes: a named form or image shadows properties of document and window.
function getter<T>(proto: object, key: string): (of: object) => T {
  const get = Object.getOwnPropertyDescriptor(proto, key)!.get!
  return (of) => get.call(of) as T
}
const documentElement = getter<Element>(Document.prototype, 'documentElement')
// One overload only: `.call` on the whole of them takes the last one, Electron's <webview>.
const createElement = Document.prototype.createElement as (this: Document, tag: string) => HTMLElement
const { elementsFromPoint } = Document.prototype
const { append, remove, matches, setAttribute, getBoundingClientRect } = Element.prototype
const { showPopover } = HTMLElement.prototype
const { addEventListener } = EventTarget.prototype

const open = (box: Element): boolean => matches.call(box, ':popover-open')
// Through el.style, as the page's CSP can refuse a <style>; important, as the page's own rules may be.
const dress = (el: HTMLElement, style: Record<string, string>) => {
  for (const [name, value] of Object.entries(style)) el.style.setProperty(name, value, 'important')
}

const BOX = {
  position: 'fixed', inset: 'auto', margin: '0', padding: '0', 'box-sizing': 'border-box', 'max-width': 'none', 'max-height': 'none',
  opacity: '1', visibility: 'visible', transform: 'none', 'pointer-events': 'none',
  border: '2px solid #3b82f6', background: 'rgba(59, 130, 246, 0.15)',
}

export interface Picker {
  start(id: number): void
  /** The pointer is there, in the page's own pixels: main keeps the mouse from the page and says so. */
  move(x: number, y: number): void
  /** The user clicked there. Always answered. */
  pick(x: number, y: number): void
  stop(): void
}

/** `send` gets null when the page's side ends a pick. */
export function installPicker(send: (id: number, picked: PickedElement | null) => void): Picker {
  let current: { id: number; box?: HTMLElement; timer?: ReturnType<typeof setInterval> } | null = null
  let pointer: { x: number; y: number } | null = null
  let frame = 0

  const stop = () => {
    if (!current) return
    clearInterval(current.timer)
    cancelAnimationFrame(frame)
    if (current.box) remove.call(current.box)
    current = pointer = null
    frame = 0
  }
  const end = (picked: PickedElement | null) => {
    if (!current) return
    const { id } = current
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
    elementsFromPoint.call(document, x, y).find((el) => el !== current?.box && visible(el))

  const draw = () => guarded(() => {
    frame = 0
    if (!current?.box || !pointer) return
    const el = under(pointer.x, pointer.y)
    dress(current.box, { ...BOX, display: el ? 'block' : 'none' })
    if (!el) return
    const { left, top, width, height } = getBoundingClientRect.call(el)
    dress(current.box, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
  })
  const redraw = () => {
    if (current && pointer) frame ||= requestAnimationFrame(draw)
  }

  return {
    stop,
    start(id) {
      stop()
      current = { id }
      guarded(() => {
        const box = createElement.call(document, 'div')
        dress(box, { ...BOX, display: 'block', width: '0', height: '0' })
        // A popover goes to the top layer, above the page's own.
        setAttribute.call(box, 'popover', 'manual')
        const timer = setInterval(() => {
          // Hidden or taken out by the page: the user would be picking without a sign of it.
          if (!open(box)) end(null)
          // What is there can change with the pointer at rest.
          else redraw()
        }, CHECK_MS)
        current = { id, box, timer }
        append.call(documentElement(document), box)
        showPopover.call(box)
      })
      // The same function every time: a no-op unless document.open() removed it.
      addEventListener.call(window, 'scroll', redraw, true)
    },
    move(x, y) {
      pointer = { x, y }
      redraw()
    },
    pick(x, y) {
      guarded(() => {
        const el = current?.box && open(current.box) && visible(current.box) ? under(x, y) : undefined
        // Gone before reading, or the box counts among the page's elements.
        if (current?.box) remove.call(current.box)
        end(el ? readElement(el) : null)
      })
    },
  }
}
