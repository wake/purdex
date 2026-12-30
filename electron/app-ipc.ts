// `ipcMain` for the channels only our own App windows may call: a message from anyone else never reaches the listener.
import { ipcMain, BrowserWindow, session, type IpcMain, type IpcMainInvokeEvent } from 'electron'

/** True only for the top frame of an App window: not a guest view, and not a window a guest opened. */
export function isAppSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  // Never throws: nothing catches an exception out of an `on` listener, so it would reach the user as an error dialog.
  try {
    const { sender } = event
    if (sender.isDestroyed()) return false
    // Read once, on entry: it turns null after a navigation or destroy, and so may mainFrame.
    const frame = event.senderFrame
    return BrowserWindow.fromWebContents(sender)?.webContents === sender
      && sender.session === session.defaultSession
      && frame !== null && frame === sender.mainFrame
  } catch {
    return false // a destroyed object throws on read
  }
}

export const appIpc = {
  handle(channel: string, listener: Parameters<IpcMain['handle']>[1]): void {
    ipcMain.handle(channel, (event, ...args) => (isAppSender(event) ? listener(event, ...args) : undefined))
  },
  on(channel: string, listener: Parameters<IpcMain['on']>[1]): void {
    ipcMain.on(channel, (event, ...args) => {
      if (isAppSender(event)) listener(event, ...args)
    })
  },
}
