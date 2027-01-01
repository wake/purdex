// Find in page for a pane's WebContentsView. The bar is drawn by the App page; main owns the search and its result.
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserViewManager } from './browser-view-manager'
import { focusPage } from './browser-focus'

export interface PageFind {
  result: { active: number; matches: number } | null
  find(text: string, forward: boolean): void
  close(): void
}

/** Without `requested` (a mini window has no find bar) the page keeps its Cmd-F. */
export function attachFind(wc: WebContents, { changed, requested }: { changed: () => void; requested?: () => void }): PageFind {
  // Compared here, so that a view rebuilt after a discard starts a new search by itself.
  let text = ''
  let requestId: number | null = null

  const stop = (action: 'clearSelection' | 'keepSelection') => {
    if (wc.isDestroyed()) return
    wc.stopFindInPage(action)
    text = ''
    requestId = null
    page.result = null
    changed()
  }

  const page: PageFind = {
    result: null,
    find(next, forward) {
      if (next === '') return stop('clearSelection') // findInPage throws on it
      if (wc.isDestroyed()) return
      // Electron's findNext means "begin a new search", not "go to the next match".
      const fresh = next !== text
      requestId = wc.findInPage(next, { forward, findNext: fresh })
      text = next
      if (fresh && page.result) {
        page.result = null // the last text's
        changed()
      }
    },
    close: () => stop('keepSelection'),
  }

  // Not waiting for finalUpdate. Chromium reports again, under the same id, when the page changes.
  wc.on('found-in-page', (_event, result) => {
    if (result.requestId !== requestId) return
    page.result = { active: result.activeMatchOrdinal, matches: result.matches }
    changed()
  })

  if (requested) {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.meta || input.control || input.alt) return
      // Cmd-G, with Shift backwards: the page's own when nothing is searched for. `code` only where the key types no Latin letter.
      if (text && (input.key.toLowerCase() === 'g' || (input.code === 'KeyG' && !/^[a-z]$/i.test(input.key)))) {
        event.preventDefault()
        page.find(text, !input.shift)
        return
      }
      if (input.shift) return
      // `code` covers layouts that type no Latin f.
      if (input.key !== 'f' && input.code !== 'KeyF') return
      event.preventDefault()
      requested()
    })
  }

  return page
}

export function requestFind(win: BrowserWindow, paneId: string): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return
  // The keyboard is in the view; the bar's input cannot take it from there by itself.
  win.webContents.focus()
  win.webContents.send('browser-view:find-requested', paneId)
}

/** Closes the search and gives the page the keyboard back. */
export function closeFind(entry: NonNullable<ReturnType<BrowserViewManager['getEntry']>>): void {
  entry.find.close()
  focusPage(entry)
}
