// What the pages of the browser panes download: who it belongs to, how many at once, and what is shown of it.
import { app, shell, type BrowserWindow, type DownloadItem, type Event, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { statfs, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { safeFileName, saveToDownloads } from './browser-download-file'
import { limiter, openedUrls, type PageWindows } from './browser-popups'
import { logUrlError } from './browser-url'

const MAX_ACTIVE = 3
const MAX_STARTS = 10
const MAX_ROWS = 3
// Protection, not a size limit: a download of any size may run, but not until it fills the disk.
const FREE_RESERVE = 1024 ** 3

async function freeBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir)
  return bavail * bsize
}

interface DownloadRow {
  id: number
  name: string
  /** `unmarked`: saved, but without the quarantine mark. */
  state: 'active' | 'done' | 'unmarked' | 'failed'
}

interface Row extends DownloadRow {
  /** Only while it can still be cancelled. */
  item?: DownloadItem
  /** Where it was saved; never leaves main. */
  path?: string
  /** The order rows ended in. */
  ended?: number
}

interface Pane {
  allowStart: () => boolean
  active: number
  /** Replaced, not emptied, by forget: a download keeps the list it started with. */
  rows: Row[]
  forgotten: boolean
}

interface Owner {
  paneId: string
  popup?: BrowserWindow
  /** A tab's view that never had a page: its window, and the pane content's url. */
  blank?: { window: BrowserWindow; from: string }
}

export function downloadPane(
  entries: Iterable<{
    paneId: string
    view: { webContents: WebContents }
    pageWindows: PageWindows
    window: BrowserWindow
    tabWindow: BrowserWindow
    from: string
    loaded: object | null
  }>,
  wc: WebContents,
): Owner | undefined {
  for (const { paneId, view, pageWindows, window, tabWindow, from, loaded } of entries) {
    if (view.webContents === wc) {
      // A mini window (its tabs go elsewhere) has no pane content to put back.
      const blank = window === tabWindow && loaded === null && !wc.getURL()
      return { paneId, blank: blank ? { window, from } : undefined }
    }
    const popup = pageWindows.popupOf(wc)
    if (popup) return { paneId, popup }
  }
  return undefined
}

// A popup opened on the download itself never gets a page.
function closeIfEmpty(popup: BrowserWindow, item: DownloadItem): void {
  if (popup.webContents.getURL() || item.getURLChain()[0] !== openedUrls.get(popup)) return
  // Not from inside will-download, and only if still empty by then.
  setImmediate(() => {
    if (!popup.isDestroyed() && !popup.webContents.isDestroyed() && !popup.webContents.getURL()) popup.close()
  })
}

// The pane content is this download itself, so it would download again each time the view is rebuilt.
function tellDownloadOnly(paneId: string, blank: Owner['blank'], asked: string): void {
  if (!blank || !URL.canParse(blank.from) || new URL(blank.from).href !== asked) return
  try {
    if (!blank.window.isDestroyed()) blank.window.webContents.send('browser-view:download-only', paneId, blank.from)
  } catch { /* window closing */ }
}

export class BrowserDownloads {
  private panes = new Map<string, Pane>()
  private tmpDir?: string
  private lastId = 0
  private lastEnded = 0

  constructor(private deps: {
    paneOf(wc: WebContents): Owner | undefined
    changed(paneId: string): void
    /** Bytes free on the disk of `dir`; tests give their own. */
    freeSpace?(dir: string): Promise<number>
  }) {}

  rows(paneId: string): DownloadRow[] {
    return (this.panes.get(paneId)?.rows ?? []).map(({ id, name, state }) => ({ id, name, state }))
  }

  show(paneId: string, id: number): void {
    const path = this.panes.get(paneId)?.rows.find((row) => row.id === id)?.path
    if (path) shell.showItemInFolder(path)
  }

  /** Takes the row away; a download still running is cancelled with it. */
  dismiss(paneId: string, id: number): void {
    const rows = this.panes.get(paneId)?.rows
    const at = rows?.findIndex((row) => row.id === id) ?? -1
    if (!rows || at < 0) return
    const [{ item }] = rows.splice(at, 1)
    this.deps.changed(paneId)
    // Last: it sends `done` at once, which must find the row gone.
    item?.cancel()
  }

  forget(paneId: string): void {
    const pane = this.panes.get(paneId)
    if (!pane) return
    pane.rows = []
    pane.forgotten = true
    this.dropIfDone(paneId, pane)
  }

  onWillDownload(event: Event, item: DownloadItem, wc: WebContents | null | undefined): void {
    const owner = wc && !wc.isDestroyed() ? this.deps.paneOf(wc) : undefined
    if (!owner) return event.preventDefault()
    const { paneId, popup, blank } = owner
    if (popup) closeIfEmpty(popup, item)

    let pane = this.panes.get(paneId)
    if (!pane) this.panes.set(paneId, (pane = { allowStart: limiter(MAX_STARTS), active: 0, rows: [], forgotten: false }))
    pane.forgotten = false
    const { rows } = pane
    const raw = item.getFilename()
    const name = safeFileName(raw)
    const url = item.getURL()
    const logged = URL.canParse(url) ? url : 'about:blank'
    if (pane.active >= MAX_ACTIVE || !pane.allowStart()) {
      event.preventDefault()
      return this.endRow(paneId, rows, this.addRow(rows, name), 'failed')
    }
    pane.active++
    const row = this.addRow(rows, name)
    row.item = item
    this.deps.changed(paneId)
    const fail = (err: unknown) => {
      logUrlError('[browser-download] failed:', logged, err)
      this.endRow(paneId, rows, row, 'failed')
    }
    const release = () => {
      pane.active--
      this.dropIfDone(paneId, pane)
    }

    // All of it before returning, or Electron asks where to save.
    try {
      const dir = (this.tmpDir ??= mkdtempSync(join(app.getPath('temp'), 'purdex-download-')))
      const tmp = join(dir, randomUUID())
      item.setSavePath(tmp)
      let ended = false
      let noSpace = false
      let checking = false
      let checkedAt = 0
      // Cancels when what is left of `size` bytes no longer fits beside the reserve. Looks at most once a second.
      const checkSpace = async (size: number) => {
        if (checking || Date.now() - checkedAt < 1000) return
        checking = true
        checkedAt = Date.now()
        try {
          const free = await (this.deps.freeSpace ?? freeBytes)(dir)
          // The answer may come after the download ended.
          if (ended) return
          // What has arrived is already missing from `free`.
          if (free - FREE_RESERVE >= Math.max(0, size - item.getReceivedBytes())) return
          noSpace = true
          item.cancel()
        } catch (err) {
          logUrlError('[browser-download] free space unknown:', logged, err)
        } finally {
          checking = false
        }
      }
      // Chromium has given up retrying by now, and would not send `done` by itself.
      item.on('updated', (_event, state) => {
        if (state === 'interrupted') item.cancel()
        else void checkSpace(0)
      })
      // 0 when the size is unknown.
      const total = item.getTotalBytes()
      const asked = item.getURLChain()[0]
      // Last, and `once`: the slot comes back here or in the catch below, never both.
      item.once('done', async (_event, state) => {
        ended = true
        // Nothing left to cancel: a row dismissed from here on leaves the saving alone.
        row.item = undefined
        let saved: Awaited<ReturnType<typeof saveToDownloads>>
        try {
          if (state !== 'completed') throw Object.assign(new Error(), { code: noSpace ? 'ENOSPC' : state })
          saved = await saveToDownloads(tmp, raw, app.getPath('downloads'))
        } catch (err) {
          await unlink(tmp).catch(() => {})
          release()
          return fail(err)
        }
        const { path, markError } = saved
        if (markError) logUrlError('[browser-download] not marked:', logged, markError)
        try {
          app.dock?.downloadFinished(path)
        } catch { /* the file is saved either way */ }
        release()
        this.endRow(paneId, rows, row, markError ? 'unmarked' : 'done', path)
      })
      if (total > 0) void checkSpace(total)
      tellDownloadOnly(paneId, blank, asked)
    } catch (err) {
      event.preventDefault()
      release()
      fail(err)
    }
  }

  private addRow(rows: Row[], name: string): Row {
    const row: Row = { id: ++this.lastId, name, state: 'active' }
    rows.push(row)
    return row
  }

  private endRow(paneId: string, rows: Row[], row: Row, state: DownloadRow['state'], path?: string): void {
    row.item = undefined
    // Dismissed, or forgotten since the download started: nobody is shown this.
    if (this.panes.get(paneId)?.rows !== rows || !rows.includes(row)) return
    Object.assign(row, { state, path, name: path ? basename(path) : row.name, ended: ++this.lastEnded })
    const over = rows.filter((r) => r.state !== 'active')
    if (over.length > MAX_ROWS) rows.splice(rows.indexOf(over.reduce((a, b) => (a.ended! < b.ended! ? a : b))), 1)
    this.deps.changed(paneId)
  }

  private dropIfDone(paneId: string, pane: Pane): void {
    if (pane.forgotten && pane.active === 0) this.panes.delete(paneId)
  }
}
