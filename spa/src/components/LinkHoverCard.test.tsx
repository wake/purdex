import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { LinkHoverCard } from './LinkHoverCard'
import { hoverLink, leaveLink, getLinkHover, resetLinkHover } from '../lib/terminal-link/link-hover'

const url = 'https://example.com/a/very/long/path?q=1'

function show(anchor = { left: 100, top: 300, bottom: 320 }) {
  act(() => { hoverLink('o', url, anchor); vi.advanceTimersByTime(500) })
}

describe('LinkHoverCard', () => {
  beforeEach(() => {
    vi.useFakeTimers(); resetLinkHover()
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60)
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

  it('closes on window blur', () => {
    render(<LinkHoverCard />)
    show()
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(getLinkHover()).toBeNull()
    expect(screen.queryByTestId('link-hover-card')).toBeNull()
  })
})
