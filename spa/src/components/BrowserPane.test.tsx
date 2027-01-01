import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, render, cleanup, screen, fireEvent } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'
import { useTabStore } from '../stores/useTabStore'
import { createTab } from '../types/tab'
import { getPrimaryPane } from '../lib/pane-tree'
import { useBrowserLastUrlStore } from '../stores/useBrowserLastUrlStore'
import { useI18nStore } from '../stores/useI18nStore'
import { useUndoToast } from '../stores/useUndoToast'

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('BrowserPane', () => {
  it('renders placeholder div when electronAPI exists', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = {
      openBrowserView: () => {},
      closeBrowserView: () => {},
      navigateBrowserView: () => {},
      resizeBrowserView: () => {},
    }
    const { container } = render(<BrowserPane paneId="p2" url="https://example.com" />)
    const div = container.querySelector('[data-browser-pane="p2"]')
    expect(div).toBeInTheDocument()
  })
})

// The page is drawn over all of the App's HTML: a notice at the bottom of the window would be under it.
describe('BrowserPane and a notice', () => {
  afterEach(() => useUndoToast.setState({ toast: null, notice: null, queued: [] }))

  it('leaves room at the bottom while there is one', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { openBrowserView: () => {} }
    render(<BrowserPane paneId="p2" url="https://example.com" />)
    expect(screen.queryByTestId('browser-notice-room')).toBeNull()
    act(() => useUndoToast.getState().show('lost', () => {}, 'Copy', { persistent: true }))
    expect(screen.queryByTestId('browser-notice-room')).not.toBeNull()
    act(() => useUndoToast.getState().dismissNotice())
    expect(screen.queryByTestId('browser-notice-room')).toBeNull()
  })
})

// #1816 — the Mac App loads the SPA from the dev server, so its Electron preload can be older than this code:
// `window.electronAPI` is there but a method the pane calls is not. Each one is checked on its own; a missing
// one is a no-op, never a TypeError, and a missing `openBrowserView` (no view can ever show) renders a
// degraded state the user can leave instead of an empty pane.
describe('BrowserPane with an older preload (#1816)', () => {
  const UNSUPPORTED = "This version of the Purdex App doesn't support the built-in browser yet. Update the App."
  const BACK = 'Back to New Tab'

  function fullApi() {
    return {
      openBrowserView: vi.fn(),
      closeBrowserView: vi.fn(),
      navigateBrowserView: vi.fn(),
      resizeBrowserView: vi.fn(),
      browserViewGoBack: vi.fn(),
      browserViewGoForward: vi.fn(),
      browserViewReload: vi.fn(),
      browserViewStop: vi.fn(),
      browserViewOpenMiniWindow: vi.fn(),
    }
  }
  type Api = ReturnType<typeof fullApi>

  function setApi(api: Partial<Api>) {
    ;(window as unknown as Record<string, unknown>).electronAPI = api
  }

  function without(method: keyof Api): Partial<Api> {
    const api: Partial<Api> = fullApi()
    delete api[method]
    return api
  }

  beforeEach(() => {
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null })
  })

  it('a full electronAPI: opens the view on mount, navigates on a new url, closes it on unmount (unchanged)', () => {
    const api = fullApi()
    setApi(api)
    const { rerender, unmount } = render(<BrowserPane paneId="p2" url="https://example.com" />)

    expect(api.openBrowserView).toHaveBeenCalledWith('https://example.com', 'p2', 'https://example.com')
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByText(UNSUPPORTED)).not.toBeInTheDocument()

    rerender(<BrowserPane paneId="p2" url="https://example.org" />)
    expect(api.navigateBrowserView).toHaveBeenCalledWith('p2', 'https://example.org', 'https://example.org')

    unmount()
    expect(api.closeBrowserView).toHaveBeenCalledWith('p2')
  })

  it('without openBrowserView: no throw, and a degraded state instead of an empty pane', () => {
    setApi(without('openBrowserView'))

    expect(() => render(<BrowserPane paneId="p2" url="https://example.com" />)).not.toThrow()

    expect(screen.getByText(UNSUPPORTED)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: BACK })).toBeInTheDocument()
    // No toolbar: its buttons would drive a view that can never exist.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('no electronAPI at all: the same degraded state', () => {
    expect(() => render(<BrowserPane paneId="p2" url="https://example.com" />)).not.toThrow()
    expect(screen.getByText(UNSUPPORTED)).toBeInTheDocument()
  })

  it('the degraded state is left through its button: the pane goes back to a New Tab page', () => {
    setApi(without('openBrowserView'))
    const tab = createTab({ kind: 'browser', url: 'https://example.com' })
    useTabStore.getState().addTab(tab)
    const paneId = getPrimaryPane(tab.layout).id
    render(<BrowserPane paneId={paneId} url="https://example.com" />)

    fireEvent.click(screen.getByRole('button', { name: BACK }))

    expect(getPrimaryPane(useTabStore.getState().tabs[tab.id].layout).content).toEqual({ kind: 'new-tab' })
  })

  it('without navigateBrowserView: a new url does not throw', () => {
    setApi(without('navigateBrowserView'))
    const { rerender } = render(<BrowserPane paneId="p2" url="https://example.com" />)

    expect(() => rerender(<BrowserPane paneId="p2" url="https://example.org" />)).not.toThrow()
  })

  /**
   * React reports an error thrown by an event handler through `window.reportError` rather than out of
   * `fireEvent`, so a handler's TypeError is caught here as the error event it becomes.
   */
  function handlerErrors(fire: () => void): unknown[] {
    const errors: unknown[] = []
    const onError = (e: ErrorEvent) => { errors.push(e.error); e.preventDefault() }
    window.addEventListener('error', onError)
    try { fire() } catch (err) { errors.push(err) } finally { window.removeEventListener('error', onError) }
    return errors
  }

  it('without navigateBrowserView: entering a url in the toolbar does not throw', () => {
    setApi(without('navigateBrowserView'))
    render(<BrowserPane paneId="p2" url="https://example.com" />)
    const input = screen.getByRole('textbox')

    fireEvent.change(input, { target: { value: 'https://example.org' } })
    expect(handlerErrors(() => fireEvent.keyDown(input, { key: 'Enter' }))).toEqual([])
  })

  it('without closeBrowserView: unmount does not throw', () => {
    setApi(without('closeBrowserView'))
    const { unmount } = render(<BrowserPane paneId="p2" url="https://example.com" />)

    expect(() => unmount()).not.toThrow()
  })

  it('without resizeBrowserView: mounting does not throw, and the view still opens', () => {
    const api = without('resizeBrowserView')
    setApi(api)

    expect(() => render(<BrowserPane paneId="p2" url="https://example.com" />)).not.toThrow()
    expect(api.openBrowserView).toHaveBeenCalledWith('https://example.com', 'p2', 'https://example.com')
    expect(screen.queryByText(UNSUPPORTED)).not.toBeInTheDocument()
  })

  it('without browserViewReload: the toolbar reload does not throw', () => {
    setApi(without('browserViewReload'))
    render(<BrowserPane paneId="p2" url="https://example.com" />)

    expect(handlerErrors(() => fireEvent.click(screen.getByRole('button', { name: 'Reload' })))).toEqual([])
  })
  it('"⋯" asks main for the native menu: pane id, button corner, labels in the current language', () => {
    const browserViewMenu = vi.fn()
    setApi({ ...fullApi(), browserViewMenu } as unknown as Partial<Api>)
    useI18nStore.getState().setLocale('zh-TW')
    try {
      render(<BrowserPane paneId="p2" url="https://example.com" />)
      const more = screen.getByRole('button', { name: 'More' })
      vi.spyOn(more, 'getBoundingClientRect').mockReturnValue({ left: 12, bottom: 34 } as DOMRect)
      fireEvent.click(more)
    } finally {
      useI18nStore.getState().setLocale('en')
    }

    expect(browserViewMenu).toHaveBeenCalledWith('p2', { x: 12, y: 34 }, {
      openExternal: '在瀏覽器中開啟',
      copyUrl: '複製網址',
      popOut: '在 Mini Browser 開啟',
      devTools: '開發者工具',
    })
  })

  it('without browserViewMenu: no "⋯" button, and no throw', () => {
    setApi(fullApi())
    expect(() => render(<BrowserPane paneId="p2" url="https://example.com" />)).not.toThrow()
    expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument()
  })
})

describe('BrowserPane load error', () => {
  const ERROR = { code: -102, url: 'http://localhost:1/' }
  const REASON = 'The site refused to connect'

  function setup() {
    let push: (id: string, state: unknown) => void = () => {}
    const api = {
      openBrowserView: vi.fn(),
      browserViewReload: vi.fn(),
      onBrowserViewStateUpdate: (cb: typeof push) => { push = cb; return () => {} },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    render(<BrowserPane paneId="p3" url={ERROR.url} />)
    const send = (extra: object) => act(() => push('p3', {
      url: ERROR.url, title: '', canGoBack: false, canGoForward: false, isLoading: false, ...extra,
    }))
    return { api, send }
  }

  it('shows the reason, the url and a retry that reloads', () => {
    const { api, send } = setup()
    send({ error: ERROR })
    expect(screen.getByText(REASON)).toBeInTheDocument()
    expect(screen.getByText(ERROR.url)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(api.browserViewReload).toHaveBeenCalledWith('p3')
  })

  it('names the code of an unclassified error', () => {
    const { send } = setup()
    send({ error: { code: -2, url: ERROR.url } })
    expect(screen.getByText("Can't load the page (-2)")).toBeInTheDocument()
  })

  it('steps aside while loading, and comes back when the load stops with the error still there', () => {
    const { send } = setup()
    send({ error: ERROR, isLoading: true })
    expect(screen.queryByText(REASON)).not.toBeInTheDocument()
    send({ error: ERROR })
    expect(screen.getByText(REASON)).toBeInTheDocument()
    send({ error: null })
    expect(screen.queryByText(REASON)).not.toBeInTheDocument()
  })

  it('an older App sends no error field: nothing is shown', () => {
    const { send } = setup()
    send({})
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
})

describe('BrowserPane last url', () => {
  const A = 'https://a.example/'
  const B = 'https://b.example/'
  const A2 = 'https://a.example/later'

  beforeEach(() => {
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null })
    useBrowserLastUrlStore.setState({ byPane: {} })
  })

  function setup() {
    let push: (id: string, state: unknown) => void = () => {}
    const api = {
      openBrowserView: vi.fn(),
      navigateBrowserView: vi.fn(),
      onBrowserViewStateUpdate: (cb: typeof push) => { push = cb; return () => {} },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    const tab = createTab({ kind: 'browser', url: A })
    useTabStore.getState().addTab(tab)
    const paneId = getPrimaryPane(tab.layout).id
    const send = (extra: object, url = '') => act(() => push(paneId, {
      url, title: '', canGoBack: false, canGoForward: false, isLoading: false, ...extra,
    }))
    const stored = () => useBrowserLastUrlStore.getState().byPane[paneId]
    const mount = (url = A) => render(<BrowserPane paneId={paneId} url={url} />)
    const address = () => (screen.getByRole('textbox') as HTMLInputElement).value
    return { api, tab, paneId, send, stored, mount, address }
  }

  it('opens the recorded url, shows it before any state arrives, and does not navigate away from it', () => {
    const { api, paneId, mount, address } = setup()
    useBrowserLastUrlStore.getState().record(paneId, A, A2)
    mount()
    expect(api.openBrowserView).toHaveBeenCalledWith(A2, paneId, A)
    expect(address()).toBe(A2)
    expect(api.navigateBrowserView).not.toHaveBeenCalled()
  })

  it('ignores a record made for another content url', () => {
    const { api, paneId, mount, address } = setup()
    useBrowserLastUrlStore.getState().record(paneId, B, 'https://b.example/x')
    mount()
    expect(api.openBrowserView).toHaveBeenCalledWith(A, paneId, A)
    expect(address()).toBe(A)
  })

  it('records each successful load, including in-page changes, and leaves the tab content alone', () => {
    const { tab, send, stored, mount } = setup()
    mount()
    send({ loaded: { url: A, from: A } }, A)
    expect(stored()).toEqual({ from: A, url: A })
    send({ loaded: { url: `${A}#part`, from: A } }, `${A}#part`)
    expect(stored()).toEqual({ from: A, url: `${A}#part` })
    expect(getPrimaryPane(useTabStore.getState().tabs[tab.id].layout).content).toEqual({ kind: 'browser', url: A })
  })

  it.each([
    ['a failed load', { loaded: null, error: { code: -102, url: A } }],
    ['a 204 or a stopped first load', { loaded: null }],
    ['an older App with no loaded', {}],
  ])('records nothing for %s', (_name, state) => {
    const { send, stored, mount } = setup()
    mount()
    send(state, A)
    expect(stored()).toBeUndefined()
  })

  it('content swapped: a page of the old url is never recorded for the new one, however late it arrives', () => {
    const { api, paneId, send, stored, mount, address } = setup()
    const { rerender } = mount()
    send({ loaded: { url: A2, from: A } }, A2)
    rerender(<BrowserPane paneId={paneId} url={B} />)
    expect(api.navigateBrowserView).toHaveBeenCalledWith(paneId, B, B)
    send({ loaded: { url: `${A}late`, from: A } }, `${A}late`)
    expect(stored()).toEqual({ from: A, url: A2 })
    expect(address()).toBe(`${A}late`) // the live state still wins
    send({ loaded: { url: `${A}late`, from: A }, error: { code: -102, url: B } }, B)
    expect(stored()?.from).toBe(A)
    // B may land on the very page A did
    send({ loaded: { url: A2, from: B } }, A2)
    expect(stored()).toEqual({ from: B, url: A2 })
  })

  it('an over-long url is not recorded and clears the old record', () => {
    const { send, stored, mount } = setup()
    mount()
    send({ loaded: { url: A2, from: A } }, A2)
    send({ loaded: { url: A.padEnd(8193, 'x'), from: A } })
    expect(stored()).toBeUndefined()
  })
})
