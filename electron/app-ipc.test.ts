import { describe, it, expect, vi, beforeEach } from 'vitest'

type Fn = (event: unknown, ...args: unknown[]) => unknown

const h = vi.hoisted(() => ({
  handlers: new Map<string, Fn>(),
  listeners: new Map<string, Fn>(),
  owners: new Map<unknown, unknown>(),
  defaultSession: {},
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Fn) => h.handlers.set(channel, fn),
    on: (channel: string, fn: Fn) => h.listeners.set(channel, fn),
  },
  BrowserWindow: { fromWebContents: (wc: unknown) => h.owners.get(wc) ?? null },
  session: { defaultSession: h.defaultSession },
}))

import { appIpc } from './app-ipc'

const contents = (session: unknown = h.defaultSession) => {
  const wc = { session, mainFrame: {} as object, isDestroyed: () => false }
  h.owners.set(wc, { webContents: wc })
  return wc
}
const page = contents()
const ok = { sender: page, senderFrame: page.mainFrame }

const boom = () => { throw new TypeError('Object has been destroyed') }
const throwingGetter = (key: 'session' | 'mainFrame') => {
  const wc = contents()
  const event = { sender: wc, senderFrame: wc.mainFrame }
  Object.defineProperty(wc, key, { get: boom })
  return event
}
const destroyed = () => {
  const wc = contents()
  wc.isDestroyed = () => true
  return { sender: wc, senderFrame: wc.mainFrame }
}

const REJECTED: [string, () => unknown][] = [
  ['a sub-frame', () => ({ sender: page, senderFrame: {} })],
  ['a null senderFrame', () => ({ sender: page, senderFrame: null })],
  ['another session', () => { const wc = contents({}); return { sender: wc, senderFrame: wc.mainFrame } }],
  ['a destroyed sender', destroyed],
  ['a sender whose session throws', () => throwingGetter('session')],
  ['a sender whose mainFrame throws', () => throwingGetter('mainFrame')],
]

const run = vi.fn()
beforeEach(() => {
  run.mockReset()
  appIpc.handle('h', run)
  appIpc.on('o', run)
})

describe('appIpc from the top frame of an App window', () => {
  it('passes the event, the arguments and the return value through', () => {
    run.mockReturnValue('result')
    expect(h.handlers.get('h')!(ok, 1, 'b')).toBe('result')
    expect(run.mock.calls).toEqual([[ok, 1, 'b']])
  })

  it('passes a rejection through', async () => {
    const error = new Error('no')
    run.mockRejectedValue(error)
    await expect(h.handlers.get('h')!(ok)).rejects.toBe(error)
  })

  it('calls an `on` listener with the event and the arguments', () => {
    h.listeners.get('o')!(ok, 1, 'b')
    expect(run.mock.calls).toEqual([[ok, 1, 'b']])
  })
})

describe.each(REJECTED)('appIpc from %s', (_name, event) => {
  it('answers undefined to `handle` and ignores `on`, without throwing', () => {
    expect(h.handlers.get('h')!(event())).toBeUndefined()
    expect(() => h.listeners.get('o')!(event())).not.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
})
