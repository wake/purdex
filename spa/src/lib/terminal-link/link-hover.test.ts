import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  hoverLink, leaveLink, enterCard, leaveCard, dismissLink, dismissAllLinks,
  getLinkHover, subscribeLinkHover, resetLinkHover, hoverUrl, isLinkOwnerActive,
} from './link-hover'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

const A = 'a'
const B = 'b'
const anchor = { left: 10, top: 20, bottom: 40 }
const url = 'https://example.com/x'

describe('link-hover', () => {
  beforeEach(() => { vi.useFakeTimers(); resetLinkHover() })
  afterEach(() => { resetLinkHover(); vi.useRealTimers() })

  it('shows at 500ms, not at 499ms', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(499)
    expect(getLinkHover()).toBeNull()
    vi.advanceTimersByTime(1)
    expect(getLinkHover()).toMatchObject({ url, anchor })
  })

  it('closes 120ms after leave, not before', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    leaveLink(A)
    vi.advanceTimersByTime(119)
    expect(getLinkHover()).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(getLinkHover()).toBeNull()
  })

  it('enterCard keeps it open; leaveCard closes after 120ms', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    leaveLink(A)
    vi.advanceTimersByTime(50)
    enterCard()
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).not.toBeNull()
    leaveCard()
    vi.advanceTimersByTime(119)
    expect(getLinkHover()).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(getLinkHover()).toBeNull()
  })

  it('a different link closes the old card and restarts the 500ms timer', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    hoverLink(A, 'https://other.test', anchor)
    expect(getLinkHover()).toBeNull()
    vi.advanceTimersByTime(499)
    expect(getLinkHover()).toBeNull()
    vi.advanceTimersByTime(1)
    expect(getLinkHover()?.url).toBe('https://other.test')
  })

  it('dismissLink closes at once and cancels a pending show', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    dismissLink(A)
    expect(getLinkHover()).toBeNull()
    hoverLink(A, url, anchor)
    dismissLink(A)
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('other owner leave/dismiss do not affect A; A late leave does not close B', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    leaveLink(B)
    dismissLink(B)
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()?.url).toBe(url)
    hoverLink(B, 'https://b.test', anchor)
    expect(getLinkHover()).toBeNull()
    vi.advanceTimersByTime(500)
    leaveLink(A)
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()?.url).toBe('https://b.test')
  })

  it('same owner+url: leave then hover 50ms later keeps the card, updates anchor', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(500)
    const listener = vi.fn()
    subscribeLinkHover(listener)
    leaveLink(A)
    vi.advanceTimersByTime(50)
    hoverLink(A, url, { ...anchor, top: 99 })
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()?.anchor.top).toBe(99)
    expect(listener).toHaveBeenCalledTimes(1) // anchor update only; never closed
  })

  it('same owner+url while pending does not restart the timer', () => {
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(300)
    hoverLink(A, url, anchor)
    vi.advanceTimersByTime(200)
    expect(getLinkHover()).not.toBeNull()
  })

  it('tmux redraw every 30ms (leave+hover) for 1s still shows at 500ms', () => {
    hoverLink(A, url, anchor)
    let shownAt = -1
    for (let t = 30; t <= 1000; t += 30) {
      vi.advanceTimersByTime(30)
      leaveLink(A)
      hoverLink(A, url, anchor)
      if (shownAt < 0 && getLinkHover()) shownAt = t
    }
    expect(shownAt).toBeGreaterThan(0)
    expect(shownAt).toBeLessThanOrEqual(510)
    expect(getLinkHover()).not.toBeNull()
  })

  it('dismissAllLinks closes any owner', () => {
    hoverLink(B, url, anchor)
    vi.advanceTimersByTime(500)
    dismissAllLinks()
    expect(getLinkHover()).toBeNull()
  })
})

describe('hoverUrl / isLinkOwnerActive', () => {
  beforeEach(() => { vi.useFakeTimers(); resetLinkHover(); useUISettingsStore.setState({ linkHoverPreview: true }) })
  afterEach(() => { resetLinkHover(); vi.useRealTimers(); useUISettingsStore.setState({ linkHoverPreview: true }) })

  it('opens a card for http(s) urls, any case', () => {
    hoverUrl(A, 'HTTPS://e.com', anchor)
    vi.advanceTimersByTime(500)
    expect(getLinkHover()?.url).toBe('HTTPS://e.com')
  })

  it.each(['mailto:a@b.c', '/relative', 'javascript:alert(1)'])('ignores %s', (u) => {
    hoverUrl(A, u, anchor)
    vi.advanceTimersByTime(500)
    expect(getLinkHover()).toBeNull()
    expect(isLinkOwnerActive(A)).toBe(false)
  })

  it('ignores everything when the switch is off', () => {
    useUISettingsStore.setState({ linkHoverPreview: false })
    hoverUrl(A, url, anchor)
    vi.advanceTimersByTime(500)
    expect(getLinkHover()).toBeNull()
    expect(isLinkOwnerActive(A)).toBe(false)
  })

  it('isLinkOwnerActive is true while pending and shown, only for the owner, false after close', () => {
    expect(isLinkOwnerActive(A)).toBe(false)
    hoverLink(A, url, anchor)
    expect(isLinkOwnerActive(A)).toBe(true)
    expect(isLinkOwnerActive(B)).toBe(false)
    vi.advanceTimersByTime(500)
    expect(isLinkOwnerActive(A)).toBe(true)
    dismissLink(A)
    expect(isLinkOwnerActive(A)).toBe(false)
  })
})
