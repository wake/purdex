// The pick under way on one pane's view: main's side of it.
import type { MouseInputEvent, Point, WebContents, WebFrameMain } from 'electron'
import { readPicked, type PickedElement } from './browser-pick-result'

/** The second half of a double click comes after the pick: it must not press the page's button. */
const QUIET_MS = 500

export interface PagePick {
  readonly active: boolean
  /** False when the page cannot be picked from. */
  start(): boolean
  stop(): void
  /** The page's answer; only the first one of a pick under way counts. */
  take(frame: WebFrameMain | null, data: unknown): PickedElement | null
  /** Ends the pick when the page can no longer be picked from. */
  recheck(): void
}

export function attachPick(wc: WebContents, { canStart, changed, origin }: {
  canStart: () => boolean
  changed: () => void
  /** Where the view's top left corner is on the screen. */
  origin: () => Point
}): PagePick {
  // Goes with every start, so that a late answer to an earlier pick is told apart.
  let id = 0
  let active = false
  /** The left button went down during this pick. */
  let pressed = false
  /** And up again: the page was asked what is there, and only now has an answer to give. */
  let clicked = false
  let quietUntil = 0
  const end = () => {
    if (!active) return false
    active = false
    changed()
    return true
  }
  const stop = () => {
    if (end() && !wc.isDestroyed()) wc.send('browser-view:pick-stop')
  }

  // Before the page: its own Escape handling (a modal dialog) must not run, nor the button that has the focus.
  wc.on('before-input-event', (event, input) => {
    if (!active || input.type !== 'keyDown' || !['Escape', 'Enter', ' '].includes(input.key)) return
    if (input.meta || input.control || input.alt || input.shift) return
    event.preventDefault()
    if (input.key === 'Escape') stop()
  })
  // Here and not in the page: a frame of another site, or a document the page wrote anew, hears the mouse before the preload could.
  wc.on('before-mouse-event', (event, mouse: MouseInputEvent) => {
    if (!active && Date.now() >= quietUntil) return
    if (!active) {
      if (mouse.type === 'mouseDown' || mouse.type === 'mouseUp') event.preventDefault()
      return
    }
    const left = mouse.button === 'left'
    // The wheel goes on scrolling the page.
    if (!['mouseMove', 'mouseDown', 'mouseUp', 'contextMenu'].includes(mouse.type)) return
    event.preventDefault()
    if (clicked) return
    if (mouse.type === 'mouseDown' && left) pressed = true
    const picks = mouse.type === 'mouseUp' && left && pressed
    if (!picks && mouse.type !== 'mouseMove') return
    // x and y are those of the frame under the pointer; the screen's are the same for all.
    const { x, y } = origin()
    const zoom = wc.getZoomFactor()
    const at = [((mouse.globalX ?? 0) - x) / zoom, ((mouse.globalY ?? 0) - y) / zoom]
    if (picks) {
      clicked = true
      quietUntil = Date.now() + QUIET_MS
    }
    wc.send(picks ? 'browser-view:pick-at' : 'browser-view:pick-move', ...at)
  })
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) stop()
  })
  // One started while a navigation was already under way: the overlay goes with the old document.
  wc.on('did-navigate', stop)
  wc.on('render-process-gone', end)

  return {
    get active() { return active },
    start() {
      if (!canStart()) return false
      if (active) return true
      active = true
      pressed = clicked = false
      wc.send('browser-view:pick-start', ++id)
      wc.focus()
      changed()
      return true
    },
    stop,
    take(frame, data) {
      if (!active || !frame || frame !== wc.mainFrame || typeof data !== 'object' || data === null) return null
      const { id: answered, picked } = data as Record<string, unknown>
      if (answered !== id) return null
      if (picked === null) end()
      // No click, no element: what the page says of its own accord is not the user's.
      if (picked === null || !clicked) return null
      end()
      const element = readPicked(picked)
      // Nothing of the page's in the line.
      if (!element) console.warn('[browser-view] pick result refused')
      return element
    },
    recheck() {
      if (active && !canStart()) stop()
    },
  }
}
