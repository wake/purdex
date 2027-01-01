import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'

const deliver = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../lib/browser-pick/deliver', () => ({ deliverPicked: deliver }))

type Listener = (id: string, value: unknown) => void
let onState: Listener, onPicked: Listener, onFind: (id: string) => void
const unsubscribe = vi.fn()
const makeApi = () => ({
  browserViewFind: vi.fn(),
  browserViewFindClose: vi.fn(),
  onBrowserViewFindRequested: (cb: (id: string) => void) => { onFind = cb; return () => {} },
  openBrowserView: vi.fn(),
  closeBrowserView: vi.fn(),
  browserViewPick: vi.fn(async () => {}),
  browserViewPickTarget: vi.fn(),
  onBrowserViewPicked: (cb: Listener) => { onPicked = cb; return unsubscribe },
  onBrowserViewStateUpdate: (cb: Listener) => { onState = cb; return () => {} },
})
let api: ReturnType<typeof makeApi>
const show = () => render(<BrowserPane paneId="p1" url="https://a.example/" />)
const button = () => screen.getByRole('button', { name: 'Select element' })
const state = (over: object) => act(() => onState('p1', { url: 'https://a.example/', title: '', canGoBack: false, canGoForward: false, isLoading: false, loaded: { url: 'https://a.example/', from: 'https://a.example/' }, ...over }))

beforeEach(() => { vi.clearAllMocks(); api = makeApi(); window.electronAPI = api as never })
afterEach(() => { cleanup(); delete window.electronAPI })

describe('picking an element', () => {
  it.each(['browserViewPick', 'onBrowserViewPicked', 'browserViewPickTarget'] as const)('has no button in an App without %s', (method) => {
    delete (api as Partial<typeof api>)[method]
    show()
    expect(screen.queryByRole('button', { name: 'Select element' })).toBeNull()
  })

  it('starts with one press and ends with the next', () => {
    show()
    state({})
    fireEvent.click(button())
    expect(button()).toHaveAttribute('aria-pressed', 'false') // main has not said so
    state({ picking: true })
    expect(button()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button())
    expect(api.browserViewPick.mock.calls).toEqual([['p1', true], ['p1', false]])
  })

  it('ends with Esc on the pane, and leaves Esc alone when nothing is being picked', () => {
    show()
    fireEvent.keyDown(button(), { key: 'Escape' })
    expect(api.browserViewPick).not.toHaveBeenCalled()
    state({ picking: true })
    fireEvent.keyDown(button(), { key: 'Escape' })
    expect(api.browserViewPick.mock.calls).toEqual([['p1', false]])
  })

  it('ends with Esc in the find bar, which stays', () => {
    show()
    state({ picking: true })
    act(() => onFind('p1'))
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Escape' })
    expect(api.browserViewPick.mock.calls).toEqual([['p1', false]])
    expect(screen.getByTestId('find-bar')).toBeInTheDocument()
    state({})
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Escape' })
    expect(screen.queryByTestId('find-bar')).toBeNull()
  })

  it.each([['the first page is not there yet', null], ['it is not a web page', { url: 'about:blank', from: 'about:blank' }]])('cannot start while %s', (_when, loaded) => {
    show()
    expect(button()).toBeDisabled()
    state({ loaded })
    expect(button()).toBeDisabled()
    state({})
    expect(button()).toBeEnabled()
  })

  it('cannot start on a page that failed to load, and can still end', () => {
    show()
    state({ error: { code: -102, url: 'https://a.example/' } })
    expect(button()).toBeDisabled()
    state({ error: { code: -102, url: 'https://a.example/' }, picking: true })
    expect(button()).toBeEnabled()
  })

  it('takes no result once the tab is left', () => {
    const { rerender } = show()
    expect(unsubscribe).not.toHaveBeenCalled()
    rerender(<BrowserPane paneId="p1" url="https://a.example/" isActive={false} />)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('delivers what was picked in this pane, and not in another', () => {
    const { unmount } = show()
    const picked = { page: 'https://a.example/', element: {} }
    onPicked('p2', picked)
    expect(deliver).not.toHaveBeenCalled()
    onPicked('p1', picked)
    expect(deliver.mock.calls).toEqual([['p1', picked, expect.any(Function)]])
    unmount()
    expect(unsubscribe).toHaveBeenCalled()
  })
})
