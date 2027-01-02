// electron/ready-windows.ts — which windows have a page that listens (#4490). The SPA says `spa:ready` once per document,
// so a window is not ready from the moment its main frame starts on a new document until that document says so itself.

/** The part of `webContents` this needs. */
export interface ReadyContents {
  isDestroyed(): boolean
  on(event: string, listener: (...args: any[]) => void): unknown // eslint-disable-line @typescript-eslint/no-explicit-any
}

export const ERR_ABORTED = -3

interface WindowState {
  /** The document now in the window has said ready. */
  said: boolean
  /** Its main frame is on its way to another document, which may still come to nothing. */
  leaving: boolean
  /** How many times its document was replaced. */
  page: number
}

export class ReadyWindows<T extends ReadyContents> {
  private readonly states = new WeakMap<T, WindowState>()

  /** `onReady`: whenever a window becomes able to receive. */
  constructor(private readonly onReady: (wc: T) => void) {}

  has(wc: T): boolean {
    const state = this.states.get(wc)
    return !!state && state.said && !state.leaving
  }

  /** Tells the page now in the window from the ones before it. */
  pageOf(wc: T): number | undefined {
    return this.states.get(wc)?.page
  }

  /** `wc` said `spa:ready`. While it is leaving this is the old document's, sent before the navigation started. */
  add(wc: T): void {
    const state = this.states.get(wc)
    if (!state) return
    state.said = true
    if (!state.leaving) this.onReady(wc)
  }

  /** The window closed. */
  delete(wc: T): void {
    this.states.delete(wc)
  }

  /** From the window's creation on, before its first load: a navigation that started unseen could not be told apart. */
  watch(wc: T): void {
    const state: WindowState = { said: false, leaving: false, page: 0 }
    this.states.set(wc, state)
    const replaced = () => { state.said = state.leaving = false; state.page++ }
    wc.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) state.leaving = true
    })
    wc.on('did-navigate', replaced)
    // Not `did-fail-load`: that one also comes when a document already in place loses the rest of its HTML, and runs on.
    wc.on('did-fail-provisional-load', (_event, code: number, _description, _url, isMainFrame: boolean) => {
      if (isMainFrame && code !== ERR_ABORTED) replaced() // an error page took its place
    })
    wc.on('render-process-gone', replaced)
    // Blocked, a download, a 204, stopped: the old document stayed, and it will not say ready a second time.
    wc.on('did-stop-loading', () => {
      if (!state.leaving || wc.isDestroyed()) return
      state.leaving = false
      if (this.has(wc)) this.onReady(wc)
    })
  }
}
