import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { createRegistry } from './registry'
import { createXtermLinkProvider } from './xterm-provider'
import { getLinkHover, resetLinkHover } from './link-hover'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

function makeTerm(
  lineText: string,
  opts?: { padded?: string; cells?: Array<[string, number]> },
): Terminal {
  const cells = opts?.cells ?? lineText.split('').map((c) => [c, 1] as [string, number])
  const flat: Array<{ chars: string; width: number }> = []
  for (const [c, w] of cells) {
    flat.push({ chars: c, width: w })
    for (let i = 1; i < w; i++) flat.push({ chars: '', width: 0 })
  }
  return {
    buffer: {
      active: {
        getLine: (y: number) => y !== 0 ? undefined : {
          length: flat.length,
          translateToString: (trimRight?: boolean) =>
            trimRight ? lineText : (opts?.padded ?? lineText),
          getCell: (x: number) => {
            const cell = flat[x]
            return cell ? { getWidth: () => cell.width, getChars: () => cell.chars } : undefined
          },
        },
      },
    },
  } as unknown as Terminal
}

describe('createXtermLinkProvider', () => {
  it('calls back with no links when no matcher produces results', () => {
    const registry = createRegistry()
    const provider = createXtermLinkProvider(registry, () => ({}), makeTerm('hello'))
    const cb = vi.fn()
    provider.provideLinks(1, cb)
    expect(cb).toHaveBeenCalledWith([])
  })

  it('builds ILink per matched token with 1-indexed range', () => {
    const registry = createRegistry()
    registry.registerMatcher({
      id: 'm', type: 'url',
      provide: () => [{ text: 'foo', range: { startCol: 2, endCol: 5 } }],
    })
    const provider = createXtermLinkProvider(registry, () => ({ hostId: 'h1' }), makeTerm('  foo'))
    const cb = vi.fn()
    provider.provideLinks(1, cb)
    expect(cb).toHaveBeenCalledTimes(1)
    const links = cb.mock.calls[0][0]
    expect(links).toHaveLength(1)
    expect(links[0].text).toBe('foo')
    expect(links[0].range).toEqual({
      start: { x: 3, y: 1 },
      end:   { x: 5, y: 1 },
    })
  })

  it('activate dispatches token to registry with ctx', () => {
    const registry = createRegistry()
    registry.registerMatcher({
      id: 'm', type: 'url',
      provide: () => [{ text: 'x', range: { startCol: 0, endCol: 1 } }],
    })
    const open = vi.fn()
    registry.registerOpener({ id: 'o', canOpen: () => true, open })
    const provider = createXtermLinkProvider(registry, () => ({ hostId: 'h2' }), makeTerm('x'))
    const cb = vi.fn()
    provider.provideLinks(1, cb)
    const link = cb.mock.calls[0][0][0]
    const event = new MouseEvent('click')
    link.activate(event, 'x')
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'url', text: 'x' }),
      { hostId: 'h2' },
      event,
    )
  })

  it('skips empty callback when terminal buffer line missing', () => {
    const registry = createRegistry()
    const term = { buffer: { active: { getLine: () => undefined } } } as unknown as Terminal
    const provider = createXtermLinkProvider(registry, () => ({}), term)
    const cb = vi.fn()
    provider.provideLinks(99, cb)
    expect(cb).toHaveBeenCalledWith([])
  })

  it('requests trimmed line text (trimRight=true) so matcher columns reflect content', () => {
    const registry = createRegistry()
    const calls: string[] = []
    registry.registerMatcher({
      id: 'm', type: 'url',
      provide: (line) => { calls.push(line); return [] },
    })
    // Untrimmed returns padded text; trimmed returns just 'foo'
    const provider = createXtermLinkProvider(registry, () => ({}), makeTerm('foo', { padded: 'foo             ' }))
    provider.provideLinks(1, vi.fn())
    expect(calls).toEqual(['foo'])
  })

  it('converts JS offset to terminal column for CJK prefix', () => {
    // 完整：https://x
    // JS offsets:   完(0) 整(1) ：(2) h(3) t(4) t(5) p(6) s(7) :(8) /(9) /(10) x(11)
    // Cells (cols): 完(0-1) 整(2-3) ：(4-5) h(6) t(7) t(8) p(9) s(10) :(11) /(12) /(13) x(14)
    const lineText = '完整：https://x'
    const cells: Array<[string, number]> = [
      ['完', 2], ['整', 2], ['：', 2],
      ['h', 1], ['t', 1], ['t', 1], ['p', 1], ['s', 1], [':', 1], ['/', 1], ['/', 1], ['x', 1],
    ]
    const registry = createRegistry()
    registry.registerMatcher({
      id: 'm', type: 'url',
      // matcher returns JS offsets (mirroring matchAll's m.index)
      provide: () => [{ text: 'https://x', range: { startCol: 3, endCol: 12 } }],
    })
    const provider = createXtermLinkProvider(registry, () => ({}), makeTerm(lineText, { cells }))
    const cb = vi.fn()
    provider.provideLinks(1, cb)
    const link = cb.mock.calls[0][0][0]
    // terminal col: 'h' start col=6 → 1-indexed start x=7; 'x' end col=14 (exclusive endCol=15), 1-indexed inclusive end=15
    expect(link.range).toEqual({
      start: { x: 7, y: 1 },
      end:   { x: 15, y: 1 },
    })
  })
})

describe('createXtermLinkProvider hover', () => {
  const rect = (o: Partial<DOMRect> = {}) => ({ left: 100, top: 50, width: 800, height: 480, ...o }) as DOMRect

  function setup(opts: { type?: string; viewportY?: number; rect?: DOMRect | null; startY?: number; owner?: string } = {}) {
    const registry = createRegistry()
    registry.registerMatcher({
      id: 'm', type: opts.type ?? 'url',
      provide: () => [{ text: 'https://e.com', range: { startCol: 4, endCol: 17 } }],
    })
    const base = makeTerm('    https://e.com')
    const term = Object.assign(base, {
      cols: 80, rows: 24,
      element: { querySelector: () => (opts.rect === null ? null : { getBoundingClientRect: () => opts.rect ?? rect() }) },
    })
    ;(term.buffer.active as unknown as { viewportY: number }).viewportY = opts.viewportY ?? 0
    const line = term.buffer.active.getLine(0)
    term.buffer.active.getLine = () => line
    const provider = createXtermLinkProvider(registry, () => ({}), term, opts.owner ? { owner: opts.owner } : undefined)
    const cb = vi.fn()
    provider.provideLinks(opts.startY ?? 1, cb)
    return { link: cb.mock.calls[0][0][0] as import('@xterm/xterm').ILink, registry }
  }
  const ev = (buttons = 0) => ({ buttons }) as MouseEvent

  beforeEach(() => { vi.useFakeTimers(); resetLinkHover(); useUISettingsStore.setState({ linkHoverPreview: true }) })
  afterEach(() => { resetLinkHover(); vi.useRealTimers() })

  it('hover shows the card at 500ms with the computed anchor; leave closes it', () => {
    const { link } = setup()
    link.hover?.(ev(), 'https://e.com')
    vi.advanceTimersByTime(500)
    // cellW = 800/80 = 10, cellH = 480/24 = 20; x=5 -> left 100+4*10, row 0
    expect(getLinkHover()).toEqual({ url: 'https://e.com', anchor: { left: 140, top: 50, bottom: 70 } })
    link.leave?.(ev(), 'https://e.com')
    vi.advanceTimersByTime(120)
    expect(getLinkHover()).toBeNull()
  })

  it('does not forward non-url tokens', () => {
    setup({ type: 'file-path' }).link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('does not forward when the setting is off', () => {
    useUISettingsStore.setState({ linkHoverPreview: false })
    setup().link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('ignores hover while a mouse button is held (dragging)', () => {
    setup().link.hover?.(ev(1), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('uses viewportY to find the row', () => {
    const { link } = setup({ viewportY: 10, startY: 13 })
    link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(500)
    // row = 13 - 10 - 1 = 2
    expect(getLinkHover()?.anchor).toEqual({ left: 140, top: 90, bottom: 110 })
  })

  it('handles fractional cell sizes', () => {
    const { link } = setup({ rect: rect({ width: 805, height: 485 }) })
    link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(500)
    expect(getLinkHover()?.anchor.left).toBeCloseTo(100 + 4 * (805 / 80))
    expect(getLinkHover()?.anchor.bottom).toBeCloseTo(50 + 485 / 24)
  })

  it('ignores a link scrolled out of the viewport', () => {
    setup({ viewportY: 5, startY: 3 }).link.hover?.(ev(), 'x')
    setup({ viewportY: 0, startY: 25 }).link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('ignores hover when the screen is missing or zero-sized', () => {
    setup({ rect: null }).link.hover?.(ev(), 'x')
    setup({ rect: rect({ width: 0, height: 0 }) }).link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).toBeNull()
  })

  it('two terminals have separate owners: B leave does not close A', () => {
    const a = setup({ owner: 'A' })
    const b = setup({ owner: 'B' })
    a.link.hover?.(ev(), 'x')
    vi.advanceTimersByTime(500)
    b.link.leave?.(ev(), 'x')
    vi.advanceTimersByTime(1000)
    expect(getLinkHover()).not.toBeNull()
  })
})
