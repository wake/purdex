// What the pages of the browser panes download: who it belongs to, how many at once, and what is shown of it.
import { app, type BrowserWindow, type DownloadItem, type Event, type WebContents } from 'electron'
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
  state: 'done' | 'unmarked' | 'failed'
}

interface Pane {
  allowStart: () => boolean
  active: number
  /** Replaced, not emptied, by forget: a download keeps the list it started with. */
  rows: DownloadRow[]
  forgotten: boolean
}

interface Owner {
  paneId: string
  popup?: BrowserWindow
}

export function downloadPane(
  entries: Iterable<{ paneId: string; view: { webContents: WebContents }; pageWindows: PageWindows }>,
  wc: WebContents,
): Owner | undefined {
  for (const { paneId, view, pageWindows } of entries) {
    if (view.webContents === wc) return { paneId }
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

export class BrowserDownloads {
  private panes = new Map<string, Pane>()
  private tmpDir?: string
  private lastId = 0

  constructor(private deps: {
    paneOf(wc: WebContents): Owner | undefined
    changed(paneId: string): void
    /** Bytes free on the disk of `dir`; tests give their own. */
    freeSpace?(dir: string): Promise<number>
  }) {}

  rows(paneId: string): DownloadRow[] {
    return this.panes.get(paneId)?.rows ?? []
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
    const { paneId, popup } = owner
    if (popup) closeIfEmpty(popup, item)

    let pane = this.panes.get(paneId)
    if (!pane) this.panes.set(paneId, (pane = { allowStart: limiter(MAX_STARTS), active: 0, rows: [], forgotten: false }))
    pane.forgotten = false
    const { rows } = pane
    const raw = item.getFilename()
    const url = item.getURL()
    const logged = URL.canParse(url) ? url : 'about:blank'
    const fail = (err: unknown) => {
      logUrlError('[browser-download] failed:', logged, err)
      this.addRow(paneId, rows, safeFileName(raw), 'failed')
    }

    if (pane.active >= MAX_ACTIVE || !pane.allowStart()) {
      event.preventDefault()
      return this.addRow(paneId, rows, safeFileName(raw), 'failed')
    }
    pane.active++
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
      // Last, and `once`: the slot comes back here or in the catch below, never both.
      item.once('done', async (_event, state) => {
        ended = true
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
        this.addRow(paneId, rows, basename(path), markError ? 'unmarked' : 'done')
      })
      if (total > 0) void checkSpace(total)
    } catch (err) {
      event.preventDefault()
      release()
      fail(err)
    }
  }

  private addRow(paneId: string, rows: DownloadRow[], name: string, state: DownloadRow['state']): void {
    // Forgotten since the download started: nobody is shown this.
    if (this.panes.get(paneId)?.rows !== rows) return
    rows.push({ id: ++this.lastId, name, state })
    if (rows.length > MAX_ROWS) rows.shift()
    this.deps.changed(paneId)
  }

  private dropIfDone(paneId: string, pane: Pane): void {
    if (pane.forgotten && pane.active === 0) this.panes.delete(paneId)
  }
}
