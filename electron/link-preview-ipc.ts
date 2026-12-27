// electron/link-preview-ipc.ts — the `link-preview:fetch` channel of the link hover card. The rules are in
// link-preview.ts and the files it imports; this only wires them to Node's DNS and HTTP and to the renderer.
// Only a request from the main frame of a SPA window is answered; anything else gets null.
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { Resolver } from 'node:dns/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import { createLinkPreviewService, isSpaMainFrame } from './link-preview'
import { createNodeDeps } from './link-preview-node'
import type { WindowManager } from './window-manager'

export function registerLinkPreviewIpc(windowManager: WindowManager): void {
  const service = createLinkPreviewService({ ...createNodeDeps({ Resolver, http, https }), now: Date.now })
  ipcMain.handle('link-preview:fetch', (event, url: unknown) =>
    isSpaMainFrame(event, windowManager.getAllWindows(), (wc) => BrowserWindow.fromWebContents(wc as WebContents))
      ? service.get(url)
      : null,
  )
}
