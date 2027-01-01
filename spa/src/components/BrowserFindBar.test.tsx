import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, render, cleanup, screen, fireEvent } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'
import { clearAllFinds } from '../lib/conversations/find-memory'
import { IS_MAC } from '../lib/find-shortcut'
import { useI18nStore } from '../stores/useI18nStore'

type Find = { active: number; matches: number } | null

let states: Set<(id: string, state: unknown) => void>
let requests: Set<(id: string) => void>

function fullApi() {
  return {
    openBrowserView: vi.fn(),
    browserViewFind: vi.fn(),
    browserViewFindClose: vi.fn(),
    onBrowserViewFindRequested: vi.fn((cb: (id: string) => void) => { requests.add(cb); return () => { requests.delete(cb) } }),
    onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { states.add(cb); return () => states.delete(cb) },
  }
}
let api: ReturnType<typeof fullApi>

beforeEach(() => {
  states = new Set()
  requests = new Set()
  api = fullApi()
  ;(window as unknown as Record<string, unknown>).electronAPI = api
})

afterEach(() => {
  cleanup()
  clearAllFinds()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

const t = (key: string, params?: Record<string, number>) => useI18nStore.getState().t(key, params)
const pane = () => document.querySelector('[data-browser-pane]') as HTMLElement
const input = () => screen.getByTestId('find-input') as HTMLInputElement
const count = () => screen.getByTestId('find-count').textContent
const cmdF = (el: Element = pane()) => fireEvent.keyDown(el, { key: 'f', metaKey: IS_MAC, ctrlKey: !IS_MAC })
const request = (id: string) => act(() => requests.forEach((cb) => cb(id)))
const send = (find: Find | undefined) => act(() => states.forEach((cb) => cb('p1', {
  url: 'https://a.example/', title: '', canGoBack: false, canGoForward: false, isLoading: false, find,
})))
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const mount = (isFocusTarget = false) => render(<BrowserPane paneId="p1" url="https://a.example/" isFocusTarget={isFocusTarget} />)

describe('find in page', () => {
  it('Cmd-F opens the bar with the focus, and again takes it back with the text selected', () => {
    mount()
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(cmdF()).toBe(false) // default prevented
    expect(document.activeElement).toBe(input())
    expect(input().placeholder).toBe(t('browser.find_placeholder'))
    expect(input().maxLength).toBe(1000) // main refuses a longer text
    type('abc')
    input().setSelectionRange(3, 3)
    input().blur()
    cmdF()
    expect(document.activeElement).toBe(input())
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 3])
  })

  it("a request from main opens only the pane it names, and is unsubscribed on unmount", () => {
    const { unmount } = mount()
    request('other')
    expect(screen.queryByTestId('find-bar')).toBeNull()
    request('p1')
    expect(document.activeElement).toBe(input())
    unmount()
    expect(requests.size).toBe(0)
  })

  it('typing, Enter, Shift-Enter and the buttons search; Escape closes', () => {
    mount()
    cmdF()
    type('abc')
    expect(api.browserViewFind.mock.calls).toEqual([['p1', 'abc', true]])
    fireEvent.keyDown(input(), { key: 'Enter' })
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })
    fireEvent.click(screen.getByTestId('find-next'))
    fireEvent.click(screen.getByTestId('find-prev'))
    expect(api.browserViewFind.mock.calls.slice(1).map((c) => c[2])).toEqual([true, false, true, false])
    expect(api.browserViewFind.mock.calls.every((c) => c[1] === 'abc')).toBe(true)
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(api.browserViewFindClose.mock.calls).toEqual([['p1']])
    cmdF()
    expect(input().value).toBe('')
  })

  it('the close button closes too', () => {
    mount()
    cmdF()
    fireEvent.click(screen.getByTestId('find-close'))
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(api.browserViewFindClose).toHaveBeenCalledWith('p1')
  })

  it('an emptied input sends the empty text, and then Enter sends nothing', () => {
    mount()
    cmdF()
    type('abc')
    type('')
    expect(api.browserViewFind).toHaveBeenLastCalledWith('p1', '', true)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(api.browserViewFind).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('find-next')).toBeDisabled()
  })

  it("an IME's Enter and Escape are not ours", () => {
    mount()
    cmdF()
    type('abc')
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input(), { key: 'Escape', isComposing: true })
    expect(api.browserViewFind).toHaveBeenCalledTimes(1)
    expect(api.browserViewFindClose).not.toHaveBeenCalled()
    expect(input()).toBeInTheDocument()
  })

  it('the count: empty without text or result, "no results", or n / m', () => {
    mount()
    cmdF()
    send({ active: 1, matches: 3 })
    expect(count()).toBe('') // no text
    type('abc')
    expect(count()).toBe(t('room.search.count', { current: 1, total: 3 }))
    expect(screen.getByTestId('find-next')).toBeEnabled()
    send({ active: 0, matches: 0 })
    expect(count()).toBe(t('room.search.none'))
    expect(screen.getByTestId('find-next')).toBeDisabled()
    expect(screen.getByTestId('find-prev')).toBeDisabled()
    send(null)
    expect(count()).toBe('')
  })

  // A view rebuilt after an idle discard: no result until asked.
  it('a remount without a result keeps the text, searches nothing by itself, and Enter or a button searches', () => {
    const first = mount()
    cmdF()
    type('abc')
    first.unmount()
    api.browserViewFind.mockClear()
    mount()
    send(null)
    expect(input().value).toBe('abc')
    expect(count()).toBe('')
    expect(api.browserViewFind).not.toHaveBeenCalled()
    expect(screen.getByTestId('find-prev')).toBeEnabled()
    fireEvent.keyDown(input(), { key: 'Enter' })
    fireEvent.click(screen.getByTestId('find-next'))
    expect(api.browserViewFind.mock.calls).toEqual([['p1', 'abc', true], ['p1', 'abc', true]])
  })

  it("a remount takes the focus only in the tab's focus pane; Cmd-F takes it in any", () => {
    const first = mount()
    cmdF()
    first.unmount()
    const second = mount()
    expect(document.activeElement).toBe(document.body)
    cmdF()
    expect(document.activeElement).toBe(input())
    second.unmount()
    mount()
    expect(document.activeElement).toBe(document.body)
    fireEvent.click(screen.getByTestId('find-close'))
    cmdF() // counts from the start again
    cmdF()
    expect(document.activeElement).toBe(input())
    fireEvent.keyDown(input(), { key: 'Escape' })
    cmdF()
    expect(document.activeElement).toBe(input())
    cleanup()
    mount(true)
    expect(document.activeElement).toBe(input())
  })

  it.each(['browserViewFind', 'browserViewFindClose', 'onBrowserViewFindRequested'] as const)(
    'an App without %s offers no search: Cmd-F is left alone',
    (method) => {
      delete (api as Partial<typeof api>)[method]
      mount()
      expect(cmdF()).toBe(true)
      expect(screen.queryByTestId('find-bar')).toBeNull()
      expect(requests.size).toBe(0)
    },
  )
})

describe('Cmd-G', () => {
  const cmdG = (el: Element, shiftKey = false) => fireEvent.keyDown(el, { key: shiftKey ? 'G' : 'g', shiftKey, metaKey: IS_MAC, ctrlKey: !IS_MAC })

  it('goes to the next match, with Shift to the previous, from the bar and from the address bar', () => {
    mount()
    cmdF()
    type('abc')
    send({ active: 1, matches: 3 })
    api.browserViewFind.mockClear()
    expect(cmdG(input())).toBe(false) // default prevented
    cmdG(input(), true)
    cmdG(screen.getByRole('textbox'))
    expect(api.browserViewFind.mock.calls).toEqual([['p1', 'abc', true], ['p1', 'abc', false], ['p1', 'abc', true]])
  })

  it('does nothing with the bar closed, its text remembered or not, or with no text', () => {
    mount()
    expect(cmdG(pane())).toBe(true)
    cmdF()
    cmdG(input())
    expect(api.browserViewFind).not.toHaveBeenCalled()
    type('abc')
    fireEvent.click(screen.getByTestId('find-close'))
    api.browserViewFind.mockClear()
    expect(cmdG(pane())).toBe(true)
    expect(api.browserViewFind).not.toHaveBeenCalled()
  })
})
