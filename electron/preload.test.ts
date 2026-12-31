import { describe, it, expect, vi, beforeEach } from 'vitest'

type OpenInTab = (url: string, hostId?: string) => void
const h = vi.hoisted(() => ({
  api: {} as Record<string, (...a: never[]) => unknown>,
  listeners: new Map<string, (...a: unknown[]) => void>(),
  send: vi.fn(),
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: typeof h.api) => { h.api = api } },
  ipcRenderer: { send: h.send, invoke: vi.fn(), on: (c: string, f: (...a: unknown[]) => void) => h.listeners.set(c, f), removeListener: vi.fn() },
}))

// #4490: main closes the mini window on this answer, so it says yes only when the page's code has opened the tab.
describe('a page moving into a tab', () => {
  const listen = (cb: OpenInTab) => (h.api.onBrowserViewOpenInTab as unknown as (cb: OpenInTab) => () => void)(cb)
  const move = (...args: unknown[]) => h.listeners.get('browser-view:open-in-tab')!({}, ...args)
  const answers = () => h.send.mock.calls.filter(([channel]) => channel === 'browser-view:moved-to-tab').map(([, ...args]) => args)

  beforeEach(async () => {
    vi.resetModules()
    h.listeners.clear()
    h.send.mockClear()
    await import('./preload')
  })

  it('answers yes after the tab is open, and never shows the page the id', () => {
    const opened = vi.fn(() => expect(answers()).toEqual([]))
    listen(opened)
    move('https://a.example/', 'hostA', 'id-1')
    expect(opened.mock.calls).toEqual([['https://a.example/', 'hostA']])
    expect(answers()).toEqual([['id-1', true]])
  })

  it('answers no when opening it failed', () => {
    listen(() => { throw new Error('no tab') })
    expect(() => move('https://a.example/', undefined, 'id-1')).toThrow('no tab')
    expect(answers()).toEqual([['id-1', false]])
  })

  it('answers no when nobody listens: not yet, or no longer', () => {
    move('https://a.example/', undefined, 'id-1')
    listen(vi.fn())()
    move('https://a.example/', undefined, 'id-2')
    expect(answers()).toEqual([['id-1', false], ['id-2', false]])
  })

  it('a link opened from a page asks for no answer', () => {
    const opened = vi.fn()
    listen(opened)
    move('https://a.example/')
    expect(opened).toHaveBeenCalledTimes(1)
    expect(answers()).toEqual([])
  })
})
