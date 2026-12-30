import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'
import { BrowserDownloadRows } from './BrowserDownloadRows'
import type { BrowserViewState } from '../hooks/useBrowserViewState'

type Rows = NonNullable<BrowserViewState['downloads']>
const SHOW = 'Show in Finder'
const CLOSE = 'Close'
const FAILED = 'Download failed'
const UNMARKED = 'Not marked as downloaded from the web'

function setApi(api: Record<string, unknown>) {
  ;(window as unknown as Record<string, unknown>).electronAPI = api
}

function fullApi() {
  const api = { browserViewDownloadShow: vi.fn(), browserViewDownloadDismiss: vi.fn() }
  setApi(api)
  return api
}

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

const row = (name: string) => screen.getByText(name).parentElement as HTMLElement

describe('BrowserDownloadRows', () => {
  it('no rows: the live region is mounted and empty', () => {
    const { container } = render(<BrowserDownloadRows paneId="p1" rows={[]} />)
    const region = container.firstElementChild as HTMLElement
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toBeEmptyDOMElement()
    // In a short pane the rows scroll, so that every one can be cancelled and the page keeps some room.
    expect(region.className).toBe('shrink-0 max-h-1/2 overflow-y-auto')
  })

  it('active: a spinner, the name and close, which dismisses', () => {
    const api = fullApi()
    render(<BrowserDownloadRows paneId="p1" rows={[{ id: 7, name: 'a.zip', state: 'active' }]} />)
    expect(row('a.zip').textContent).toBe('a.zip')
    expect(row('a.zip').querySelector('.animate-spin')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('button', { name: SHOW })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: CLOSE }))
    expect(api.browserViewDownloadDismiss).toHaveBeenCalledWith('p1', 7)
  })

  it('active to done is the same DOM row, with Show in Finder', () => {
    fullApi()
    const { rerender } = render(<BrowserDownloadRows paneId="p1" rows={[{ id: 7, name: 'a.zip', state: 'active' }]} />)
    const before = row('a.zip')
    rerender(<BrowserDownloadRows paneId="p1" rows={[{ id: 7, name: 'a (1).zip', state: 'done' }]} />)
    expect(row('a (1).zip')).toBe(before)
    expect(before.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('button', { name: SHOW })).toBeInTheDocument()
    expect(screen.queryByText(FAILED)).toBeNull()
    expect(screen.queryByText(UNMARKED)).toBeNull()
    expect(screen.getByText('a (1).zip')).toHaveAttribute('title', 'a (1).zip')
  })

  it('several rows: each says its own state and its buttons send its own id', () => {
    const api = fullApi()
    const rows: Rows = [
      { id: 1, name: 'ok.zip', state: 'done' },
      { id: 2, name: 'bare.zip', state: 'unmarked' },
      { id: 3, name: 'bad.zip', state: 'failed' },
    ]
    render(<BrowserDownloadRows paneId="p1" rows={rows} />)
    expect(row('bare.zip')).toHaveTextContent(UNMARKED)
    expect(row('bad.zip')).toHaveTextContent(FAILED)
    expect(screen.getAllByRole('button', { name: SHOW })).toHaveLength(2)
    expect(row('bad.zip')).not.toHaveTextContent(SHOW)

    fireEvent.click(screen.getAllByRole('button', { name: SHOW })[1])
    expect(api.browserViewDownloadShow).toHaveBeenCalledWith('p1', 2)
    fireEvent.click(screen.getAllByRole('button', { name: CLOSE })[2])
    expect(api.browserViewDownloadDismiss).toHaveBeenCalledWith('p1', 3)
  })

  it.each(['browserViewDownloadShow', 'browserViewDownloadDismiss'] as const)('an older preload without %s: clicking does not throw', (method) => {
    const api: Record<string, unknown> = fullApi()
    delete api[method]
    const onError = vi.fn((e: ErrorEvent) => e.preventDefault())
    window.addEventListener('error', onError)
    render(<BrowserDownloadRows paneId="p1" rows={[{ id: 1, name: 'ok.zip', state: 'done' }]} />)
    fireEvent.click(screen.getByRole('button', { name: SHOW }))
    fireEvent.click(screen.getByRole('button', { name: CLOSE }))
    window.removeEventListener('error', onError)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('download rows in the browser pane', () => {
  function paneWithState() {
    let send: (id: string, state: unknown) => void = () => {}
    setApi({
      openBrowserView: vi.fn(),
      onBrowserViewStateUpdate: (cb: typeof send) => { send = cb; return () => {} },
    })
    const view = render(<BrowserPane paneId="p1" url="https://example.com/" />)
    const push = (extra: object) => act(() => send('p1', {
      url: 'https://example.com/', title: '', canGoBack: false, canGoForward: false, isLoading: false, ...extra,
    }))
    return { ...view, push }
  }

  it('sits between the toolbar and the content area', () => {
    const { container, push } = paneWithState()
    push({ downloads: [{ id: 1, name: 'ok.zip', state: 'done' }] })
    const content = container.querySelector('[data-browser-pane="p1"]')!.lastElementChild!
    expect(content.previousElementSibling).toContainElement(screen.getByText('ok.zip'))
    expect(content).not.toContainElement(screen.getByText('ok.zip'))
  })

  it('a state without downloads (older App) has no rows', () => {
    const { container, push } = paneWithState()
    push({})
    expect(container.querySelector('[aria-live="polite"]')).toBeEmptyDOMElement()
  })
})
