// spa/src/components/BrowserNewTabSection.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { BrowserNewTabSection } from './BrowserNewTabSection'
import { useI18nStore } from '../stores/useI18nStore'
import { useBrowserHistoryStore } from '../stores/useBrowserHistoryStore'

const onSelect = vi.fn()

beforeEach(() => {
  cleanup()
  onSelect.mockClear()
  useI18nStore.setState({ t: (k: string) => k })
  useBrowserHistoryStore.setState({ urls: [] })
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
