import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { LinkHoverCard } from './LinkHoverCard'
import { ConfirmDialog } from './ConfirmDialog'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { resetLinkPreviewCache } from '../lib/link-preview/preview-cache'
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

describe('LinkHoverCard preview content', () => {
  const urlB = 'https://example.org/b'
  const anchor = { left: 100, top: 300, bottom: 320 }
  const fetchLinkPreview = vi.fn()
  const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
  const showUrl = (u: string) => act(() => { hoverLink('o', u, anchor); vi.advanceTimersByTime(500) })
  const saved = window.electronAPI

  beforeEach(() => {
    vi.useFakeTimers(); resetLinkHover(); resetLinkPreviewCache(); fetchLinkPreview.mockReset()
    useUISettingsStore.setState({ linkHoverPreview: true })
    window.electronAPI = { fetchLinkPreview } as never
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60)
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
  })
  afterEach(() => { vi.restoreAllMocks(); resetLinkHover(); resetLinkPreviewCache(); window.electronAPI = saved; vi.useRealTimers() })

  it('asks the bridge only once the card is shown', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'T' })
    render(<LinkHoverCard />)
    act(() => { hoverLink('o', url, anchor); vi.advanceTimersByTime(499) })
    await flush()
    expect(fetchLinkPreview).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    await flush()
    expect(fetchLinkPreview).toHaveBeenCalledTimes(1)
    expect(fetchLinkPreview).toHaveBeenCalledWith(url)
  })

  it('shows title, site name and description instead of the url', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'Title', siteName: 'Site', description: 'Desc' })
    render(<LinkHoverCard />)
    showUrl(url)
    expect(screen.getByTestId('link-hover-card').textContent).toBe(url)
    await flush()
    const card = screen.getByTestId('link-hover-card')
    expect(card.textContent).toBe('TitleSiteDesc')
    expect(screen.getByText('Title').className).toMatch(/font-medium.*line-clamp-2|line-clamp-2.*font-medium/)
    expect(screen.getByText('Site').className).toMatch(/text-text-muted/)
    expect(screen.getByText('Desc').className).toMatch(/text-text-secondary/)
    expect(card.className).not.toContain('break-all')
  })

  it('shows only the url when the page has nothing', async () => {
    fetchLinkPreview.mockResolvedValue(null)
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    expect(screen.getByTestId('link-hover-card').textContent).toBe(url)
  })

  it('does not show a result that arrives after the card moved to another url', async () => {
    let resolveA!: (v: unknown) => void
    fetchLinkPreview.mockImplementation((u: string) => u === url ? new Promise((r) => { resolveA = r }) : new Promise(() => {}))
    render(<LinkHoverCard />)
    showUrl(url)
    showUrl(urlB)
    resolveA({ title: 'A title' })
    await flush()
    expect(screen.getByTestId('link-hover-card').textContent).toBe(urlB)
  })

  it('moving from a loaded A to an unloaded B has no A title in the first render', async () => {
    fetchLinkPreview.mockImplementation((u: string) => u === url ? Promise.resolve({ title: 'A title' }) : new Promise(() => {}))
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    expect(screen.getByTestId('link-hover-card').textContent).toBe('A title')
    showUrl(urlB)
    expect(screen.getByTestId('link-hover-card').textContent).toBe(urlB)
  })

  it('renders markup in a title as text', async () => {
    fetchLinkPreview.mockResolvedValue({ title: '<b>x</b>' })
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    const card = screen.getByTestId('link-hover-card')
    expect(card.textContent).toBe('<b>x</b>')
    expect(card.querySelector('b')).toBeNull()
  })

  const IMG = 'data:image/png;base64,AAAA'
  const ICO = 'data:image/gif;base64,AAA='

  it('puts the thumbnail on top and the favicon before the site name', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'Title', siteName: 'Site', description: 'Desc', image: IMG, favicon: ICO })
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    const card = screen.getByTestId('link-hover-card')
    const imgs = card.querySelectorAll('img')
    expect(imgs).toHaveLength(2)
    const [thumb, fav] = Array.from(imgs)
    expect(thumb.getAttribute('src')).toBe(IMG)
    expect(thumb.className).toMatch(/max-h-40/)
    expect(thumb.className).toMatch(/object-cover/)
    expect(thumb.getAttribute('alt')).toBe('')
    expect(thumb.getAttribute('draggable')).toBe('false')
    expect(card.firstElementChild).toBe(thumb)
    expect(fav.getAttribute('src')).toBe(ICO)
    expect(fav.className).toMatch(/w-4/)
    expect(fav.nextElementSibling?.textContent).toBe('Site') // same line, before the site name
    expect(card.textContent).toBe('TitleSiteDesc')
  })

  it('hides an image that fails to load', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'Title', siteName: 'Site', image: IMG, favicon: ICO })
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    const card = screen.getByTestId('link-hover-card')
    act(() => { fireEvent.error(card.querySelectorAll('img')[0]) })
    expect(card.querySelectorAll('img')).toHaveLength(1)
    act(() => { fireEvent.error(card.querySelectorAll('img')[0]) })
    expect(card.querySelectorAll('img')).toHaveLength(0)
    expect(card.textContent).toBe('TitleSite')
  })

  it('never renders a non-data value into any src', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'Title', image: 'https://evil.com/a.png', favicon: 'http://evil.com/f.ico' })
    render(<LinkHoverCard />)
    showUrl(url)
    await flush()
    const card = screen.getByTestId('link-hover-card')
    expect(card.querySelectorAll('img')).toHaveLength(0)
    expect(card.innerHTML).not.toMatch(/evil\.com/)
  })

  it('does not call the bridge when the switch is off', async () => {
    useUISettingsStore.setState({ linkHoverPreview: false })
    render(<LinkHoverCard />)
    showUrl(url) // hoverLink itself is not gated; the cache is
    await flush()
    expect(fetchLinkPreview).not.toHaveBeenCalled()
    expect(screen.getByTestId('link-hover-card').textContent).toBe(url)
  })

  it('re-decides above or below when content makes the card taller', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'T' })
    const h = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60)
    render(<LinkHoverCard />)
    act(() => { hoverLink('o', url, { left: 100, top: 100, bottom: 120 }); vi.advanceTimersByTime(500) })
    expect(screen.getByTestId('link-hover-card').style.transform).toContain('-100%')
    h.mockReturnValue(500) // taller than the 88px above, more room below
    await flush()
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.top).toBe('124px')
    expect(card.style.transform).not.toContain('-100%')
  })

  it('re-decides above or below when a thumbnail finishes loading', async () => {
    fetchLinkPreview.mockResolvedValue({ title: 'T', image: IMG })
    const h = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60)
    render(<LinkHoverCard />)
    act(() => { hoverLink('o', url, { left: 100, top: 100, bottom: 120 }); vi.advanceTimersByTime(500) })
    await flush()
    const card = screen.getByTestId('link-hover-card')
    expect(card.style.transform).toContain('-100%') // drawn, the image not decoded yet
    h.mockReturnValue(500) // the decoded thumbnail makes it taller than the 88px above
    act(() => { fireEvent.load(card.querySelector('img')!) })
    expect(card.style.top).toBe('124px')
    expect(card.style.transform).not.toContain('-100%')
  })
})
