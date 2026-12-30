// spa/src/components/BrowserNewTabSection.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { BrowserNewTabSection } from './BrowserNewTabSection'
import { useI18nStore } from '../stores/useI18nStore'
import { useBrowserHistoryStore } from '../stores/useBrowserHistoryStore'
import { useHostStore } from '../stores/useHostStore'

const onSelect = vi.fn()

beforeEach(() => {
  cleanup()
  onSelect.mockClear()
  useI18nStore.setState({ t: (k: string) => k })
  useBrowserHistoryStore.setState({ urls: [] })
})

describe('choosing whose localhost', () => {
  const host = (id: string, name: string, order: number) => ({ id, name, ip: '100.64.0.9', port: 7860, order })
  const hosts = (...list: ReturnType<typeof host>[]) => act(() => useHostStore.setState({
    hosts: Object.fromEntries(list.map((h) => [h.id, h])), hostOrder: list.map((h) => h.id),
  }))

  beforeEach(() => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { openHostBrowserView: vi.fn() }
    hosts(host('h1', 'mlab', 0), host('h2', 'mserv', 1))
  })
  afterEach(() => { delete (window as unknown as Record<string, unknown>).electronAPI })

  const input = () => screen.getByPlaceholderText('browser.url_placeholder')
  const type = (value: string) => fireEvent.change(input(), { target: { value } })
  const key = (k: string) => fireEvent.keyDown(input(), { key: k })
  const rows = () => screen.queryAllByRole('option')
  const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.textContent)
  const open = (value = 'localhost:3000') => { render(<BrowserNewTabSection onSelect={onSelect} />); type(value) }
  const URL3000 = 'http://localhost:3000/'

  it('lists this Mac and every host under the box, this Mac selected, and tells a screen reader', () => {
    open()
    expect(rows().map((r) => r.textContent)).toEqual([`browser.this_mac${URL3000}`, `mlab${URL3000}`, `mserv${URL3000}`])
    expect(selected()).toEqual([`browser.this_mac${URL3000}`])
    expect(input()).toHaveAttribute('role', 'combobox')
    expect(input()).toHaveAttribute('aria-expanded', 'true')
    expect(input()).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
    expect(input()).toHaveAttribute('aria-activedescendant', rows()[0].id)
    key('ArrowDown')
    expect(input()).toHaveAttribute('aria-activedescendant', rows()[1].id)
  })

  it('Enter straight away opens this Mac: the content has no hostId key', () => {
    open()
    key('Enter')
    expect(onSelect.mock.calls).toEqual([[{ kind: 'browser', url: URL3000 }]])
    expect(Object.keys(onSelect.mock.calls[0][0])).not.toContain('hostId')
    expect(useBrowserHistoryStore.getState().urls).toEqual([URL3000])
  })

  it('arrows stop at both ends; Enter on the second host takes it', () => {
    open()
    for (const k of ['ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowDown']) key(k)
    key('Enter')
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: URL3000, hostId: 'h2' })
    expect(useBrowserHistoryStore.getState().urls).toEqual([URL3000])
  })

  it('a row is picked with the mouse', () => {
    open()
    fireEvent.click(screen.getByRole('option', { name: /mlab/ }))
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: URL3000, hostId: 'h1' })
  })

  it.each(['github.com', 'http://0.0.0.0:3000', 'mailto:a@b.example'])('%s has no list', (value) => {
    open(value)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(input()).toHaveAttribute('aria-expanded', 'false')
  })

  it('without a host, or with an older preload, there is no list and Enter opens as before', () => {
    hosts()
    open()
    expect(screen.queryByRole('listbox')).toBeNull()
    cleanup()
    hosts(host('h1', 'mlab', 0))
    ;(window as unknown as Record<string, unknown>).electronAPI = { openBrowserView: vi.fn() }
    open()
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.submit(input().closest('form')!)
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: URL3000 })
  })

  it('follows hosts being added and removed; a removed selection falls back to the default', () => {
    open()
    key('ArrowDown'); key('ArrowDown')
    hosts(host('h1', 'mlab', 0), host('h2', 'mserv', 1), host('h3', 'air', 2))
    expect(rows()).toHaveLength(4)
    expect(selected()).toEqual([`mserv${URL3000}`])
    hosts(host('h1', 'mlab', 0))
    expect(rows()).toHaveLength(2)
    expect(selected()).toEqual([`browser.this_mac${URL3000}`])
  })

  it('a matching history entry never gets the keys: ArrowDown and Enter stay with this list', () => {
    useBrowserHistoryStore.setState({ urls: ['http://localhost:3000/hidden'] })
    open()
    key('ArrowDown')
    key('Enter')
    expect(onSelect.mock.calls).toEqual([[{ kind: 'browser', url: URL3000, hostId: 'h1' }]])
  })

  it('Esc closes it, Enter then takes the default and never a history entry; typing brings it back', () => {
    useBrowserHistoryStore.setState({ urls: ['http://localhost:3000/hidden'] })
    open()
    key('ArrowDown')
    key('Escape')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(input()).toHaveAttribute('aria-expanded', 'false')
    key('ArrowDown')
    key('Enter')
    expect(onSelect.mock.calls).toEqual([[{ kind: 'browser', url: URL3000 }]])
    type('localhost:3001')
    expect(selected()).toEqual(['browser.this_machttp://localhost:3001/'])
  })

  it('losing the focus closes it (Tab, a click elsewhere); another window taking over does not; the focus brings it back', () => {
    open()
    act(() => input().focus())
    fireEvent.blur(input()) // the window's: the box stays the active element
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(fireEvent.mouseDown(screen.getByRole('listbox'))).toBe(false) // a press in the list leaves the focus alone
    act(() => input().blur())
    expect(screen.queryByRole('listbox')).toBeNull()
    act(() => input().focus()) // back without typing: the hosts can be chosen again
    key('ArrowDown')
    key('Enter')
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: URL3000, hostId: 'h1' })
  })

  it('the last host removed while it is open: the keys do not fall through to a hidden history entry', () => {
    useBrowserHistoryStore.setState({ urls: ['http://localhost:3000/hidden'] })
    open()
    hosts()
    key('ArrowDown')
    key('Enter')
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.submit(input().closest('form')!)
    expect(onSelect.mock.calls).toEqual([[{ kind: 'browser', url: URL3000 }]])
  })

  it('a host whose id is "mac" is a host', () => {
    hosts(host('mac', 'studio', 0))
    open()
    expect(rows().map((r) => r.textContent)).toEqual([`browser.this_mac${URL3000}`, `studio${URL3000}`])
    expect(rows()[0].id).not.toBe(rows()[1].id)
    key('ArrowDown')
    key('Enter')
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: URL3000, hostId: 'mac' })
  })

  it('a selected host that is removed and comes back is not selected again', () => {
    open()
    key('ArrowDown')
    hosts(host('h2', 'mserv', 1))
    hosts(host('h1', 'mlab', 0), host('h2', 'mserv', 1))
    expect(selected()).toEqual([`browser.this_mac${URL3000}`])
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('an Enter that belongs to an input method opens nothing: %o', (init) => {
    open()
    fireEvent.keyDown(input(), { key: 'Enter', ...init })
    expect(onSelect).not.toHaveBeenCalled()
    expect(useBrowserHistoryStore.getState().urls).toEqual([])
  })

  it('moving the selection scrolls the list, and nothing around it', () => {
    const into = vi.fn()
    Element.prototype.scrollIntoView = into
    const box = (name: 'offsetTop' | 'offsetHeight', of: (el: HTMLElement) => number) =>
      vi.spyOn(HTMLElement.prototype, name, 'get').mockImplementation(function (this: HTMLElement) { return of(this) })
    const spies = [box('offsetTop', (el) => [...(el.parentElement?.children ?? [])].indexOf(el) * 30), box('offsetHeight', () => 30)]
    const client = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(40)
    try {
      open()
      const list = screen.getByRole('listbox')
      expect(list.scrollTop).toBe(0)
      key('ArrowDown'); key('ArrowDown')
      expect(list.scrollTop).toBe(50) // the third row ends at 90
      key('ArrowUp'); key('ArrowUp')
      expect(list.scrollTop).toBe(0)
      expect(into).not.toHaveBeenCalled()
    } finally {
      ;[...spies, client].forEach((s) => s.mockRestore())
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })
})

describe('BrowserNewTabSection', () => {
  // Mount-time `focus()` scrolls every scrollable ancestor to reveal the input,
  // which dragged the New Tab column past the session list. No section of the
  // New Tab page owns the caret.
  it('does not steal focus on mount', () => {
    render(<BrowserNewTabSection onSelect={onSelect} />)
    const input = screen.getByPlaceholderText('browser.url_placeholder')
    expect(document.activeElement).toBe(document.body)
    expect(document.activeElement).not.toBe(input)
  })

  it('leaves the input focusable by an explicit focus() call', () => {
    render(<BrowserNewTabSection onSelect={onSelect} />)
    const input = screen.getByPlaceholderText('browser.url_placeholder')
    expect(input).toBeInTheDocument()
    input.focus()
    expect(document.activeElement).toBe(input)
  })

  function enter(value: string) {
    render(<BrowserNewTabSection onSelect={onSelect} />)
    const input = screen.getByPlaceholderText('browser.url_placeholder')
    fireEvent.change(input, { target: { value } })
    fireEvent.submit(input.closest('form')!)
  }

  it('opens and remembers the normalized url', () => {
    enter('localhost:3000')
    expect(onSelect).toHaveBeenCalledWith({ kind: 'browser', url: 'http://localhost:3000/' })
    expect(useBrowserHistoryStore.getState().urls).toEqual(['http://localhost:3000/'])
  })

  it('does not open a non-web scheme', () => {
    enter('mailto:a@b.example')
    expect(onSelect).not.toHaveBeenCalled()
    expect(useBrowserHistoryStore.getState().urls).toEqual([])
  })
})
