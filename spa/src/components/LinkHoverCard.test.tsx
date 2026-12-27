import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { LinkHoverCard } from './LinkHoverCard'
import { ConfirmDialog } from './ConfirmDialog'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { hoverLink, leaveLink, getLinkHover, resetLinkHover } from '../lib/terminal-link/link-hover'

const url = 'https://example.com/a/very/long/path?q=1'

function show(anchor = { left: 100, top: 300, bottom: 320 }) {
  act(() => { hoverLink('o', url, anchor); vi.advanceTimersByTime(500) })
}

describe('LinkHoverCard', () => {
  beforeEach(() => {
    vi.useFakeTimers(); resetLinkHover()
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60)
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
  })
  afterEach(() => { vi.restoreAllMocks(); resetLinkHover(); vi.useRealTimers() })

  it('renders nothing until a link is shown, then only the full url', () => {
    render(<LinkHoverCard />)
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
    show()
    const card = screen.getByTestId('link-hover-card')
    expect(card.textContent).toBe(url)
  })

  it('has no label text', () => {
    render(<LinkHoverCard />)
    show()
    expect(screen.getByTestId('link-hover-card').textContent).not.toMatch(/預覽|連結|preview|link/i)
  })

  it('sits above the link by default', () => {
    render(<LinkHoverCard />)
    show()
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.top).toBe('296px') // anchor.top - 4, translated -100% by the transform
    expect(card.style.transform).toContain('-100%')
  })

  it('flips below when there is no room above', () => {
    render(<LinkHoverCard />)
    show({ left: 100, top: 10, bottom: 30 })
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.top).toBe('34px')
    expect(card.style.transform).not.toContain('-100%')
  })

  it('a card taller than the room above flips to the larger side and scrolls inside the window', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000)
    render(<LinkHoverCard />)
    show({ left: 100, top: 10, bottom: 30 })
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.top).toBe('34px')
    expect(card.style.maxHeight).toBe('758px') // 800 - 30 - 4 - 8
    expect(card.className).toContain('overflow-y-auto')
  })

  it('stays above when it fits nowhere but above has more room', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000)
    render(<LinkHoverCard />)
    show({ left: 100, top: 500, bottom: 520 })
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.transform).toContain('-100%')
    expect(card.style.maxHeight).toBe('488px') // 500 - 4 - 8
  })

  // Mutation gate: put the card back on the dialogs' z-50 (it portals after #root, so it would paint over the backdrop) → red.
  it('sits under a modal backdrop', () => {
    const z = (id: string) => Number(/z-(\d+)/.exec(screen.getByTestId(id).className)?.[1])
    render(<><LinkHoverCard /><ConfirmDialog testIdPrefix="t" title="t" body="b" confirmLabel="ok" onCancel={() => {}} onConfirm={() => {}} /></>)
    show()
    expect(z('t-dialog')).toBeGreaterThan(z('link-hover-card'))
  })

  it('clamps horizontally inside the window', () => {
    render(<LinkHoverCard />)
    show({ left: 990, top: 300, bottom: 320 })
    const left = parseFloat(screen.getByTestId('link-hover-card').style.left)
    expect(left).toBeLessThanOrEqual(1000 - 384 - 8)
  })

  it('entering the card keeps it open, leaving closes after 120ms', () => {
    render(<LinkHoverCard />)
    show()
    act(() => { leaveLink('o') })
    const card = screen.getByTestId('link-hover-card')
    act(() => { vi.advanceTimersByTime(50); fireEvent.mouseEnter(card); vi.advanceTimersByTime(1000) })
    expect(screen.queryByTestId('link-hover-card')).not.toBeNull()
    act(() => { fireEvent.mouseLeave(card); vi.advanceTimersByTime(120) })
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
  })

  // The toggle can go off with the pointer still on a link: another window's sync or a profile pull writes the store.
  it('turning the preview off cancels a pending card and closes a shown one', () => {
    useUISettingsStore.setState({ linkHoverPreview: true })
    render(<LinkHoverCard />)
    act(() => { hoverLink('o', url, { left: 100, top: 300, bottom: 320 }); vi.advanceTimersByTime(200) })
    act(() => { useUISettingsStore.setState({ linkHoverPreview: false }); vi.advanceTimersByTime(1000) })
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
    act(() => { useUISettingsStore.setState({ linkHoverPreview: true }) })
    show()
    expect(screen.queryByTestId('link-hover-card')).not.toBeNull()
    act(() => { useUISettingsStore.setState({ linkHoverPreview: false }) })
    expect(getLinkHover()).toBeNull()
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
    useUISettingsStore.setState({ linkHoverPreview: true })
  })

  // An ordinal-14 profile pull clears the field to undefined before the rehydrate puts it back on: not an off.
  it('a cleared (undefined) preview setting does not close the card', () => {
    useUISettingsStore.setState({ linkHoverPreview: true })
    render(<LinkHoverCard />)
    show()
    act(() => { useUISettingsStore.setState({ linkHoverPreview: undefined as unknown as boolean }) })
    expect(screen.queryByTestId('link-hover-card')).not.toBeNull()
    useUISettingsStore.setState({ linkHoverPreview: true })
  })

  it('closes on window blur', () => {
    render(<LinkHoverCard />)
    show()
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(getLinkHover()).toBeNull()
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
  })
})
