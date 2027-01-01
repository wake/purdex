import { StrictMode } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, fireEvent, render, cleanup } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'
import { PaneIdentityContext } from '../hooks/useActivationFocus'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { clearAllFinds, findKey, requestFind } from '../lib/conversations/find-memory'

const nextFrame = window.requestAnimationFrame
// The frame comes at once, but for the test that is about waiting for it.
beforeEach(() => { vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 0 }) })
afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
  clearAllFinds()
  usePaneFocusStore.setState({ focusRequest: null, recent: {} })
  document.body.replaceChildren()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

function install(extra: Record<string, unknown> = {}) {
  const api = { openBrowserView: vi.fn(), closeBrowserView: vi.fn(), browserViewFocus: vi.fn(), ...extra }
  ;(window as unknown as Record<string, unknown>).electronAPI = api
  return api
}

const pane = (props: Partial<Parameters<typeof BrowserPane>[0]> = {}) => (
  <PaneIdentityContext.Provider value={{ tabId: 't1', paneId: 'p1' }}>
    <BrowserPane paneId="p1" url="https://example.com" isActive isFocusTarget {...props} />
  </PaneIdentityContext.Provider>
)

const field = (html: string) => {
  document.body.insertAdjacentHTML('beforeend', html)
  return document.body.lastElementChild as HTMLElement
}

describe('a browser pane shown hands the keyboard to its page', () => {
  it('on the first mount, after the view was asked for', () => {
    const api = install()
    render(pane())
    expect(api.browserViewFocus.mock.calls).toEqual([['p1', true]])
    expect(api.openBrowserView.mock.invocationCallOrder[0]).toBeLessThan(api.browserViewFocus.mock.invocationCallOrder[0])
  })

  it('on the first mount in StrictMode too, which closes and opens the view once more', async () => {
    vi.stubGlobal('requestAnimationFrame', nextFrame)
    const api = install()
    render(<StrictMode>{pane()}</StrictMode>)
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    expect(api.browserViewFocus.mock.calls.at(-1)).toEqual(['p1', true])
    expect(api.openBrowserView.mock.invocationCallOrder.at(-1)).toBeLessThan(api.browserViewFocus.mock.invocationCallOrder.at(-1)!)
  })

  it('again each time a kept-alive tab comes back, and gives it up when that tab is left: its view stays active', () => {
    const api = install()
    const { rerender } = render(pane())
    rerender(pane({ isActive: false }))
    expect(api.browserViewFocus.mock.calls).toEqual([['p1', true], ['p1', false]])
    rerender(pane())
    expect(api.browserViewFocus.mock.calls.slice(2)).toEqual([['p1', true]])
  })

  it('and takes it from nobody by being mounted in the back', () => {
    const api = install()
    render(pane({ isActive: false }))
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('not when another pane of the tab is the focus target', () => {
    const api = install()
    render(pane({ isFocusTarget: false }))
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('not when the tab is left before the frame', async () => {
    vi.stubGlobal('requestAnimationFrame', nextFrame)
    const api = install()
    const { rerender } = render(pane())
    rerender(pane({ isActive: false }))
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    expect(api.browserViewFocus.mock.calls).toEqual([['p1', false]])
  })

  it('not when it only becomes the target while already on screen', () => {
    const api = install()
    const { rerender } = render(pane({ isFocusTarget: false }))
    rerender(pane())
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('not with the find bar open', () => {
    const api = install({ browserViewFind: vi.fn(), browserViewFindClose: vi.fn(), onBrowserViewFindRequested: () => () => {} })
    requestFind(findKey('p1', 'browser'))
    render(pane())
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  // Mounted, the bar takes the focus itself; kept alive it lost it when the tab was left.
  it('not with the find bar open in a kept-alive tab that comes back', () => {
    const api = install({ browserViewFind: vi.fn(), browserViewFindClose: vi.fn(), onBrowserViewFindRequested: () => () => {} })
    requestFind(findKey('p1', 'browser'))
    const { rerender } = render(pane())
    rerender(pane({ isActive: false }))
    act(() => (document.activeElement as HTMLElement).blur())
    api.browserViewFocus.mockClear()
    rerender(pane())
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('not from somebody typing in the address bar', () => {
    const api = install()
    const { rerender, getByRole } = render(pane({ isActive: false }))
    act(() => getByRole('textbox').focus())
    rerender(pane())
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it.each(['<div aria-modal="true"></div>', '<dialog open></dialog>'])('not while %s is up', (html) => {
    const api = install()
    field(html)
    render(pane())
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('not for a pane with no url', () => {
    const api = install()
    render(pane({ url: '' }))
    expect(api.browserViewFocus).not.toHaveBeenCalled()
  })

  it('on an explicit request, even from a field in use', () => {
    const api = install()
    render(pane())
    act(() => field('<input>').focus())
    api.browserViewFocus.mockClear()
    act(() => usePaneFocusStore.getState().requestFocus('t1', 'p1'))
    expect(api.browserViewFocus.mock.calls).toEqual([['p1', true]])
  })

  it('and does nothing with an App that cannot', () => {
    install({ browserViewFocus: undefined })
    expect(() => render(pane())).not.toThrow()
  })
})

describe('Cmd-L in a browser pane', () => {
  const focusUrl = (paneId = 'p1') => act(() => { document.dispatchEvent(new CustomEvent('browser:focus-url', { detail: paneId })) })

  it('takes the keyboard back to the App page before focusing the address bar', () => {
    const api = install({ navigateBrowserView: vi.fn() }) as ReturnType<typeof install> & { navigateBrowserView: ReturnType<typeof vi.fn> }
    const { getByRole } = render(pane())
    api.browserViewFocus.mockClear()
    const input = getByRole('textbox')
    const focus = vi.spyOn(input, 'focus')
    focusUrl()
    expect(api.browserViewFocus.mock.calls).toEqual([['p1', false]])
    expect(api.browserViewFocus.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0])
    expect(document.activeElement).toBe(input)
    // what is typed next goes there, and Enter opens it
    fireEvent.change(document.activeElement!, { target: { value: 'b.example' } })
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(api.navigateBrowserView).toHaveBeenCalledWith('p1', expect.stringContaining('b.example'))
  })

  it('leaves alone a pane it is not for', () => {
    const api = install()
    const { getByRole } = render(pane())
    api.browserViewFocus.mockClear()
    focusUrl('p2')
    expect(api.browserViewFocus).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(getByRole('textbox'))
  })

  it('still focuses the address bar with an App that cannot', () => {
    install({ browserViewFocus: undefined })
    const { getByRole } = render(pane())
    focusUrl()
    expect(document.activeElement).toBe(getByRole('textbox'))
  })
})

describe('a click in the page', () => {
  const setup = () => {
    const listeners = new Set<(id: string) => void>()
    install({ onBrowserViewFocused: (cb: (id: string) => void) => { listeners.add(cb); return () => listeners.delete(cb) } })
    return { listeners, focused: (id: string) => act(() => listeners.forEach((cb) => cb(id))) }
  }

  it('makes its pane the one used last, as a click in any other pane does', () => {
    const { focused } = setup()
    render(pane({ isFocusTarget: false }))
    usePaneFocusStore.getState().touch('t1', 'terminal')
    focused('p2')
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['terminal'])
    focused('p1')
    expect(usePaneFocusStore.getState().recent.t1).toEqual(['p1', 'terminal'])
  })

  it('is listened for only while the pane is there', () => {
    const { listeners } = setup()
    const { unmount } = render(pane())
    expect(listeners.size).toBe(1)
    unmount()
    expect(listeners.size).toBe(0)
  })
})
