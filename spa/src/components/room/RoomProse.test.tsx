// spa/src/components/room/RoomProse.test.tsx — the agent's prose in the room
// (spec §4.1): markdown at the pane's one left edge, capped by a reading
// measure only. Carried over from MessageBubble's assistant arm (T4.3).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { getLinkHover, resetLinkHover } from '../../lib/terminal-link/link-hover'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

const { deps } = vi.hoisted(() => ({ deps: { openBrowserTab: vi.fn(), openExternal: vi.fn() } }))
vi.mock('../../lib/link-open', async (orig) => ({ ...(await orig<typeof import('../../lib/link-open')>()), appLinkDeps: deps }))
import RoomProse, { RoomProseLight } from './RoomProse'

beforeEach(() => { cleanup(); deps.openBrowserTab.mockClear(); deps.openExternal.mockClear() })

describe('RoomProse', () => {
  it('renders markdown with inline code', () => {
    render(<RoomProse content="use `npm install`" />)
    expect(screen.getByText('npm install')).toBeInTheDocument()
  })

  it('renders markdown bold content', () => {
    render(<RoomProse content="**bold text**" />)
    const bold = document.querySelector('strong')
    expect(bold).toBeInTheDocument()
    expect(bold?.textContent).toBe('bold text')
  })

  it('renders a code block', () => {
    render(<RoomProse content={'```js\nconsole.log("hi")\n```'} />)
    expect(document.querySelector('code')).toBeInTheDocument()
  })

  it('is capped by a reading measure, not a percentage of the pane', () => {
    render(<RoomProse content="hi" />)
    const prose = screen.getByTestId('room-prose')
    expect(prose.className).toContain('max-w-[90ch]')
    expect(prose.className).not.toMatch(/max-w-\[\d+%\]/)
    expect(prose.className).not.toContain('justify-end')
  })

  it('draws no bubble and no avatar', () => {
    const { container } = render(<RoomProse content="test" />)
    expect(container.querySelector('[data-testid="user-bubble"]')).toBeNull()
    expect(container.querySelector('[data-testid="icon-user"]')).toBeNull()
    expect(container.querySelector('[data-testid="icon-assistant"]')).toBeNull()
  })
})

// A2 (spec §5.3): GFM tables render as a real <table>, wrapped so a wide
// table scrolls horizontally inside itself, not the whole transcript.
describe('RoomProse GFM tables (A2)', () => {
  const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |'

  it('renders a GFM table', () => {
    render(<RoomProse content={TABLE} />)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['a', 'b'])
  })

  it('table is wrapped in overflow-x-auto', () => {
    render(<RoomProse content={TABLE} />)
    expect(screen.getByRole('table').parentElement).toHaveClass('overflow-x-auto')
  })
})

// A3 (spec §5.1): body-size headings and terminal density, not Tailwind
// Typography's prose-sm scale.
describe('RoomProse worker prose scale (A3)', () => {
  it('uses the worker prose scale, not prose-sm', () => {
    render(<RoomProse content={'# h\n\ntext'} />)
    const body = screen.getByTestId('room-prose').querySelector('[data-search-unit], .worker-prose')!
    expect(body).toHaveClass('worker-prose')
    expect(body).not.toHaveClass('prose-sm')
  })
})

// P-B2.2 task 8 (spec §4.4 R1): `streaming` appends a blinking cursor after
// the markdown body. The typewriter is on spec §3's do-not-touch list.
describe('RoomProse streaming cursor (R1)', () => {
  it('streaming renders the cursor as a sibling after the prose div', () => {
    const { container } = render(<RoomProse content="partial text" streaming />)
    const wrapper = container.querySelector('[data-testid="room-prose"]')!
    const cursor = wrapper.querySelector('[data-testid="stream-cursor"]')!
    expect(cursor).toBeInTheDocument()
    expect(cursor).toHaveTextContent('▌')
    expect(cursor).toHaveClass('stream-cursor')
    expect(cursor).toHaveAttribute('aria-hidden', 'true')
    // At the end of the flow: a direct child of the wrapper, right after the
    // prose container, not inside ReactMarkdown's output.
    const prose = wrapper.querySelector('.prose')!
    expect(cursor.parentElement).toBe(wrapper)
    expect(prose.nextElementSibling).toBe(cursor)
    expect(prose.contains(cursor)).toBe(false)
    expect(wrapper.querySelectorAll('[data-testid="stream-cursor"]')).toHaveLength(1)
  })

  it('without streaming renders no cursor', () => {
    const { container } = render(<RoomProse content="done" />)
    expect(container.querySelector('[data-testid="stream-cursor"]')).toBeNull()
  })

  // #2463: the --wt-* vars its .worker-prose rules read come from RoomProse's own root, so a caller outside the execution pane
  // (deck, chat) still gets the list indent and the monospace code face. jsdom computes no custom properties, so this pins
  // the inline style on the root; the real-Chromium numbers are in the PR.
  it('carries the worker theme vars on its own root, with no pane around it', () => {
    render(<RoomProse content={'- a\n  - b\n\nuse `x`'} />)
    const root = screen.getByTestId('room-prose')
    expect(root.style.getPropertyValue('--wt-list-indent')).toBe('1.5em')
    expect(root.style.getPropertyValue('--wt-code-font')).toBe('Menlo, Monaco, monospace')
    expect(root.style.getPropertyValue('--wt-block-gap')).not.toBe('')
    expect(document.querySelector('ul ul')).not.toBeNull()
    expect(document.querySelector('p code')!.textContent).toBe('x')
  })

  it('follows the selected worker theme', async () => {
    const { useWorkerSettingsStore } = await import('../../stores/useWorkerSettingsStore')
    const { registerWorkerTheme } = await import('../../lib/worker-theme/registry')
    const { PURDEX_THEME } = await import('../../lib/worker-theme/purdex')
    registerWorkerTheme({ ...PURDEX_THEME, id: 'rp-test', vars: { ...PURDEX_THEME.vars, 'list-indent': '3em' } })
    const before = useWorkerSettingsStore.getState().theme
    useWorkerSettingsStore.setState({ theme: 'rp-test' })
    try {
      render(<RoomProse content="- a" />)
      expect(screen.getByTestId('room-prose').style.getPropertyValue('--wt-list-indent')).toBe('3em')
    } finally { useWorkerSettingsStore.setState({ theme: before }) }
  })
})

describe('RoomProse cacheKey (#2469)', () => {
  it('draws the same DOM with and without a cache key, and again from the kept tree', () => {
    const md = 'a **b** `c`\n\n- x\n- y\n\n```ts\nconst n = 1\n```'
    const plain = render(<RoomProse content={md} />)
    const want = plain.container.innerHTML
    cleanup()
    const first = render(<RoomProse content={md} cacheKey="prose-k1" />)
    expect(first.container.innerHTML).toBe(want)
    first.unmount()
    const second = render(<RoomProse content={md} cacheKey="prose-k1" />)
    expect(second.container.innerHTML).toBe(want)
  })

  it('follows a changed text under the same key', () => {
    const { rerender } = render(<RoomProse content="one" cacheKey="prose-k2" />)
    rerender(<RoomProse content="two" cacheKey="prose-k2" />)
    expect(screen.getByTestId('room-prose')).toHaveTextContent('two')
  })
})

describe('RoomProse when streaming stops (#2469)', () => {
  it('keeps the very same DOM nodes: a selection or a code block scrolled sideways survives', () => {
    const md = 'a **b** `c`\n\n```ts\nconst long = 1\n```'
    const { rerender } = render(<RoomProse content={md} streaming cacheKey="prose-s1" />)
    const body = screen.getByTestId('room-prose')
    const strong = body.querySelector('strong')!
    const pre = body.querySelector('pre')!
    const code = body.querySelector('pre code')!

    rerender(<RoomProse content={md} cacheKey="prose-s1" />)
    expect(screen.getByTestId('room-prose')).toBe(body)
    expect(body.querySelector('strong')).toBe(strong)
    expect(body.querySelector('pre')).toBe(pre)
    expect(body.querySelector('pre code')).toBe(code)

    // and from the kept tree on a later mount it still draws the same markup
    rerender(<RoomProse content={md} streaming cacheKey="prose-s1" />)
    expect(body.querySelector('strong')).toBe(strong)
  })
})

describe('RoomProseLight', () => {
  it('keeps the whole markdown source as text, in a pre-wrap box, and is no search unit', () => {
    const md = '# Title\n\n- one\n- `two`\n\n```ts\nconst needle = 1\n```'
    render(<RoomProseLight content={md} />)
    const light = screen.getByTestId('room-prose-light')
    expect(light.textContent).toBe(md)
    expect(light.querySelector('.whitespace-pre-wrap')).not.toBeNull()
    expect(light.querySelector('[data-search-unit]')).toBeNull()
    expect(light.querySelector('pre, code, li, h1')).toBeNull()
  })
})

describe('RoomProse links', () => {
  // fires the event and returns whether the default action was prevented
  const fire = (el: Element, type: 'click' | 'auxclick', init: MouseEventInit = {}) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
    fireEvent(el, ev)
    return ev.defaultPrevented
  }
  const link = (md: string) => { render(<RoomProse content={md} />); return screen.getByRole('link') }

  it('plain click opens a browser tab', () => {
    expect(fire(link('[x](https://example.com)'), 'click')).toBe(true)
    expect(deps.openBrowserTab).toHaveBeenCalledWith('https://example.com')
    expect(deps.openExternal).not.toHaveBeenCalled()
  })

  it('shift and cmd click open the system browser', () => {
    const a = link('[x](https://example.com)')
    expect(fire(a, 'click', { shiftKey: true })).toBe(true)
    expect(fire(a, 'click', { metaKey: true })).toBe(true)
    expect(deps.openExternal).toHaveBeenCalledTimes(2)
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
  })

  it('middle click opens a browser tab; right click is left alone', () => {
    const a = link('[x](https://example.com)')
    expect(fire(a, 'auxclick', { button: 1 })).toBe(true)
    expect(deps.openBrowserTab).toHaveBeenCalledWith('https://example.com')
    deps.openBrowserTab.mockClear()
    expect(fire(a, 'auxclick', { button: 2 })).toBe(false)
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
  })

  it.each(['[y](docs/a.md)', '[m](mailto:a@b.c)'])('%s is swallowed and opens nothing', (md) => {
    const a = link(md)
    expect(fire(a, 'click')).toBe(true)
    expect(fire(a, 'auxclick', { button: 1 })).toBe(true)
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
    expect(deps.openExternal).not.toHaveBeenCalled()
  })
})

// PR3 §4: the prose's links share the one hover card with the terminal.
describe('RoomProse images (#4216)', () => {
  it('draws no img: a markdown image is a plain link, so showing it sends no request', () => {
    render(<RoomProse content="see ![a chart](https://example.com/a.png) here" />)
    expect(document.querySelector('img')).toBeNull()
    const a = screen.getByRole('link', { name: 'a chart' })
    expect(a.getAttribute('href')).toBe('https://example.com/a.png')
  })

  it('an image with no alt shows its address as the link text', () => {
    render(<RoomProse content="![](https://example.com/b.png)" />)
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: 'https://example.com/b.png' })).toBeInTheDocument()
  })

  it('clicking the image link opens it like any prose link', () => {
    render(<RoomProse content="![pic](https://example.com/c.png)" />)
    fireEvent.click(screen.getByRole('link', { name: 'pic' }))
    expect(deps.openBrowserTab).toHaveBeenCalledWith('https://example.com/c.png')
  })

  it('an image inside a link is text inside that one link, not a link in a link', () => {
    render(<RoomProse content="[![badge](https://example.com/d.svg)](https://example.com/repo)" />)
    expect(document.querySelector('img')).toBeNull()
    const links = document.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toBe('https://example.com/repo')
    expect(links[0].textContent).toBe('badge')
  })
})

describe('RoomProse link hover card', () => {
  const A = 'https://a.example/x'
  const B = 'https://b.example/y'
  const md = `see [a](${A}) and [b](${B}) and [m](mailto:x@y.z) and [r](/rel)`
  const link = (name: string) => screen.getByRole('link', { name })
  const hover = (name: string, ms = 500) => act(() => { fireEvent.mouseEnter(link(name)); vi.advanceTimersByTime(ms) })

  beforeEach(() => {
    vi.useFakeTimers(); resetLinkHover()
    useUISettingsStore.setState({ linkHoverPreview: true })
  })
  afterEach(() => { cleanup(); resetLinkHover(); vi.useRealTimers() })

  it('shows after 500ms on an http(s) link and closes 120ms after leaving', () => {
    render(<RoomProse content={md} />)
    hover('a', 499)
    expect(getLinkHover()).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(getLinkHover()?.url).toBe(A)
    act(() => { fireEvent.mouseLeave(link('a')); vi.advanceTimersByTime(120) })
    expect(getLinkHover()).toBeNull()
  })

  it('mailto and relative links never open a card', () => {
    render(<RoomProse content={md} />)
    hover('m', 1000)
    hover('r', 1000)
    expect(getLinkHover()).toBeNull()
  })

  it('a click closes the card and still opens the link', () => {
    render(<RoomProse content={md} />)
    hover('a')
    expect(getLinkHover()).not.toBeNull()
    fireEvent.click(link('a'))
    expect(getLinkHover()).toBeNull()
    expect(deps.openBrowserTab).toHaveBeenCalledWith(A)
  })

  it('a middle click closes the card too', () => {
    render(<RoomProse content={md} />)
    hover('a')
    fireEvent(link('a'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(getLinkHover()).toBeNull()
    expect(deps.openBrowserTab).toHaveBeenCalledWith(A)
  })

  it('unmounting closes its own card', () => {
    const { unmount } = render(<RoomProse content={md} />)
    hover('a')
    unmount()
    expect(getLinkHover()).toBeNull()
  })

  it('moving from link A to link B swaps the card; unmounting another prose keeps it', () => {
    const other = render(<RoomProse content="[o](https://o.example)" />)
    render(<RoomProse content={md} />)
    act(() => { fireEvent.mouseEnter(link('a')); vi.advanceTimersByTime(500) })
    act(() => { fireEvent.mouseLeave(link('a')); fireEvent.mouseEnter(link('b')); vi.advanceTimersByTime(500) })
    expect(getLinkHover()?.url).toBe(B)
    other.unmount()
    expect(getLinkHover()?.url).toBe(B)
  })

  describe('scrolling', () => {
    const open = () => {
      render(<div data-testid="scroller"><RoomProse content={md} /></div>)
      hover('a')
      expect(getLinkHover()).not.toBeNull()
    }
    it('closes when a container around the link scrolls', () => {
      open()
      act(() => { fireEvent.scroll(screen.getByTestId('scroller')) })
      expect(getLinkHover()).toBeNull()
    })
    it('closes when the document scrolls', () => {
      open()
      act(() => { fireEvent.scroll(document) })
      expect(getLinkHover()).toBeNull()
    })
    it('closes when the window is the scroll target, without throwing', () => {
      open()
      expect(() => act(() => { fireEvent.scroll(window) })).not.toThrow()
      expect(getLinkHover()).toBeNull()
    })
    it('ignores a scroller that does not contain the link', () => {
      const side = document.createElement('div'); document.body.appendChild(side)
      open()
      act(() => { fireEvent.scroll(side) })
      expect(getLinkHover()).not.toBeNull()
      side.remove()
    })
    it('ignores the card itself scrolling', () => {
      const card = document.createElement('div'); document.body.appendChild(card)
      open()
      act(() => { fireEvent.scroll(card) })
      expect(getLinkHover()).not.toBeNull()
      card.remove()
    })
  })

  it('a streaming text growing under the pointer does not restart the timer, and ending the stream keeps the card', () => {
    const text = (n: number) => `see [a](${A}) ${'more '.repeat(n)}`
    const { rerender } = render(<RoomProse content={text(1)} streaming />)
    act(() => { fireEvent.mouseEnter(link('a')); vi.advanceTimersByTime(200) })
    rerender(<RoomProse content={text(5)} streaming />)
    act(() => { vi.advanceTimersByTime(150) })
    rerender(<RoomProse content={text(9)} streaming />)
    act(() => { vi.advanceTimersByTime(150) })
    expect(getLinkHover()?.url).toBe(A)
    rerender(<RoomProse content={text(9)} />)
    expect(getLinkHover()?.url).toBe(A)
  })

  it('a kept tree (same cacheKey) remounts without one prose closing another card', () => {
    const first = render(<RoomProse content={`[k](${A})`} cacheKey="k" />)
    const second = render(<RoomProse content={`[z](${B})`} cacheKey="z" />)
    hover('z')
    first.unmount()
    expect(getLinkHover()?.url).toBe(B)
    second.unmount()
    resetLinkHover()
    render(<RoomProse content={`[k](${A})`} cacheKey="k" />)
    hover('k')
    expect(getLinkHover()?.url).toBe(A)
  })
})
