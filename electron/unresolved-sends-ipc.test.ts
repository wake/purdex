import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { UnresolvedSends } from './unresolved-sends'
import type { WindowManager } from './window-manager'

type Fn = (...args: unknown[]) => unknown
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  owners: new Map<unknown, unknown>(),
  defaultSession: {},
  api: {} as Record<string, (...args: unknown[]) => unknown>,
  invoke: vi.fn(),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => h.handlers.set(channel, fn), on: () => {} },
  BrowserWindow: { fromWebContents: (wc: unknown) => h.owners.get(wc) ?? null },
  session: { defaultSession: h.defaultSession },
  contextBridge: { exposeInMainWorld: (_name: string, api: typeof h.api) => { h.api = api } },
  ipcRenderer: { invoke: h.invoke, send: () => {}, on: () => {}, removeListener: () => {} },
}))

import { registerUnresolvedSendsIpc } from './unresolved-sends-ipc'

const contents = (session: unknown = h.defaultSession) => {
  const wc = { session, mainFrame: {} as object, destroyed: false, isDestroyed: () => wc.destroyed }
  h.owners.set(wc, { webContents: wc })
  return wc
}
const event = (wc: ReturnType<typeof contents>, frame: unknown = wc.mainFrame) => ({ sender: wc, senderFrame: frame })

const main = contents()
const second = contents()
const mini = contents() // a window of its own in the default session with the same preload, but not one of WindowManager's
const listed = [main, second]
const sweep = vi.spyOn(UnresolvedSends.prototype, 'sweep')

const take = (e: unknown, page: unknown = 'reader') => (h.handlers.get('unresolved-sends:take') as Fn)(e, page, '|h|s')
const put = (e: unknown, page: unknown = 'p1', held: unknown = synthetic()) => (h.handlers.get('unresolved-sends:put') as Fn)(e, page, '|h|s', held, [])
const synthetic = () => ({ entries: [{ id: 'a', ids: ['a'], text: 'synthetic', state: 'sent', createdAt: Date.now(), undoUntil: Date.now(), startedAt: Date.now() }], owned: [], spent: [] })

beforeAll(() => {
  vi.useFakeTimers()
  registerUnresolvedSendsIpc({ getAllWindows: () => listed.map((webContents) => ({ webContents })) } as unknown as WindowManager)
})
afterAll(() => { vi.useRealTimers() })

const REFUSED: [string, () => unknown][] = [
  ['a sub-frame', () => event(main, {})],
  ['another session', () => event(contents({}))],
  ['a destroyed webContents', () => { const wc = contents(); listed.push(wc); wc.destroyed = true; return event(wc) }],
  ['a window that is not a SPA window (the mini window)', () => event(mini)],
]

describe('who may use the channels', () => {
  it.each(REFUSED)('answers nothing to %s, and stores nothing of it', (_what, from) => {
    expect(put(from())).toBeFalsy()
    expect(take(event(second))).toEqual([])
    expect(put(event(main))).toBe(true)
    expect(take(from())).toBeFalsy()
    expect(put(event(main), 'p1', { entries: [], owned: [], spent: [] })).toBe(true)
  })

  it('lets a SPA window write and another read it', () => {
    expect(put(event(main))).toBe(true)
    expect(take(event(second))).toMatchObject([{ page: 'p1', gone: false, held: { entries: [{ id: 'a' }] } }])
  })

  it('does not throw on bad arguments', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(take(event(main), null)).toBeNull()
    expect(put(event(main), 'p1', null)).toBe(false)
    warn.mockRestore()
  })
})

describe('cleanup', () => {
  it('sweeps every hour while nothing reads or writes', () => {
    sweep.mockClear()
    vi.advanceTimersByTime(60 * 60 * 1000 - 1)
    expect(sweep).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(1)
    expect(sweep).toHaveBeenCalledTimes(1)
  })
})

describe('preload', () => {
  it('passes both calls to their channels with the arguments', async () => {
    await import('./preload')
    h.api.takeUnresolvedSends?.('p', 'c')
    h.api.putUnresolvedSends?.('p', 'c', 'held', ['q'])
    expect(h.invoke.mock.calls).toEqual([['unresolved-sends:take', 'p', 'c'], ['unresolved-sends:put', 'p', 'c', 'held', ['q']]])
  })
})
