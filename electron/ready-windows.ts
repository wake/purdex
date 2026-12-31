// electron/ready-windows.ts — which windows have a page that listens (#4490). The SPA says `spa:ready` once per document,
// so a window is not ready from the moment its main frame starts on a new document until that document says so itself.

/** The part of `webContents` this needs. */
export interface ReadyContents {
  id: number
  isDestroyed(): boolean
  on(event: string, listener: (...args: any[]) => void): unknown // eslint-disable-line @typescript-eslint/no-explicit-any
}

const ERR_ABORTED = -3

export class ReadyWindows<T extends ReadyContents> {
  /** `leaving`: was ready, a navigation started, its document is still there. `gone`: replaced or crashed. */
  private readonly states = new Map<number, 'ready' | 'leaving' | 'gone'>()

  /** `onReady`: whenever a window becomes able to receive. */
  constructor(private readonly onReady: (wc: T) => void) {}

  has(id: number): boolean {
    return this.states.get(id) === 'ready'
  }

  /** `wc` said `spa:ready`. */
  add(wc: T): void {
    if (!this.states.has(wc.id)) this.listen(wc)
    this.states.set(wc.id, 'ready')
    this.onReady(wc)
  }

  /** The window closed. */
  delete(id: number): void {
    this.states.delete(id)
  }

  private listen(wc: T): void {
    const { id } = wc
    const gone = () => { if (this.states.has(id)) this.states.set(id, 'gone') }
    wc.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument && this.has(id)) this.states.set(id, 'leaving')
    })
    wc.on('did-navigate', gone)
    wc.on('did-fail-load', (_event, code: number, _description, _url, isMainFrame: boolean) => {
      if (isMainFrame && code !== ERR_ABORTED) gone() // an error page took its place
    })
    wc.on('render-process-gone', gone)
    // Blocked, a download, a 204, stopped: the old document stayed, and it will not say ready a second time.
    wc.on('did-stop-loading', () => {
      if (this.states.get(id) !== 'leaving' || wc.isDestroyed()) return
      this.states.set(id, 'ready')
      this.onReady(wc)
    })
  }
}
