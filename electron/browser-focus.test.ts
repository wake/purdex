import { describe, it, expect, vi } from 'vitest'
import { focusApp, focusPage } from './browser-focus'

const contents = () => ({ focus: vi.fn(), isDestroyed: vi.fn(() => false) })
const entry = () => {
  const window = { webContents: contents(), isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) }
  return { state: 'active' as string, error: null as object | null, window, view: { webContents: contents() } }
}
type Entry = ReturnType<typeof entry>
const focused = (e: Entry) => [e.view.webContents.focus.mock.calls.length, e.window.webContents.focus.mock.calls.length]

describe('focusPage and focusApp', () => {
  it.each<[string, (e: Entry) => void, number, number]>([
    ['all is well', () => {}, 1, 1],
    ['the view is in the background', (e) => { e.state = 'background' }, 0, 1],
    ['the error page is up', (e) => { e.error = { code: -102 } }, 0, 1],
    ['the view is destroyed', (e) => { e.view.webContents.isDestroyed.mockReturnValue(true) }, 0, 1],
    ['the App page is destroyed', (e) => { e.window.webContents.isDestroyed.mockReturnValue(true) }, 1, 0],
    ['the window is destroyed', (e) => { e.window.isDestroyed.mockReturnValue(true) }, 0, 0],
    ['the window has no focus', (e) => { e.window.isFocused.mockReturnValue(false) }, 0, 0],
  ])('when %s', (_name, arrange, page, app) => {
    const a = entry()
    arrange(a)
    focusPage(a as never)
    expect(focused(a)).toEqual([page, 0])
    const b = entry()
    arrange(b)
    focusApp(b as never)
    expect(focused(b)).toEqual([0, app])
  })
})
