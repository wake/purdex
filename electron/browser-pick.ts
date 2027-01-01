// The pick under way on one pane's view: main's side of it.
import type { WebContents, WebFrameMain } from 'electron'
import { readPicked, type PickedElement } from './browser-pick-result'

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

export function attachPick(wc: WebContents, { canStart, changed }: { canStart: () => boolean; changed: () => void }): PagePick {
  // Goes with every start, so that a late answer to an earlier pick is told apart.
  let id = 0
  let active = false
  const end = () => {
    if (!active) return false
    active = false
    changed()
    return true
  }
  const stop = () => {
    if (end() && !wc.isDestroyed()) wc.send('browser-view:pick-stop')
  }

  // Before the page: its own Escape handling (a modal dialog) must not run.
  wc.on('before-input-event', (event, input) => {
    if (!active || input.type !== 'keyDown' || input.key !== 'Escape') return
    if (input.meta || input.control || input.alt || input.shift) return
    event.preventDefault()
    stop()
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
      end()
      if (picked === null) return null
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
