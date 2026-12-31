import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { TabBar } from './TabBar'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { useSessionStore } from '../stores/useSessionStore'

const scrollOverflowState = vi.hoisted(() => ({
  canScrollLeft: false,
  canScrollRight: false,
  scrollLeft: vi.fn(),
  scrollRight: vi.fn(),
  content: [] as unknown[],
}))

vi.mock('../hooks/useScrollOverflow', () => ({
  useScrollOverflow: (content: unknown) => (scrollOverflowState.content.push(content), {
    containerRef: { current: null },
    canScrollLeft: scrollOverflowState.canScrollLeft,
    canScrollRight: scrollOverflowState.canScrollRight,
    scrollLeft: scrollOverflowState.scrollLeft,
    scrollRight: scrollOverflowState.scrollRight,
  }),
}))

beforeEach(() => {
  cleanup()
  clearModuleRegistry()
  registerModule({ id: 'session', name: 'Session', panes: [{ kind: 'tmux-session', component: () => null }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
  // Provide sessions keyed by hostId for SortableTab's label lookups
  useSessionStore.setState({ sessions: {}, activeHostId: null, activeCode: null })
  scrollOverflowState.canScrollLeft = false
  scrollOverflowState.canScrollRight = false
  scrollOverflowState.scrollLeft.mockClear()
  scrollOverflowState.scrollRight.mockClear()
})

const defaultHandlers = {
  onSelectTab: vi.fn(),
  onCloseTab: vi.fn(),
  onAddTab: vi.fn(),
  onReorderTabs: vi.fn(),
  onMiddleClick: vi.fn(),
  onContextMenu: vi.fn(),
}

// Helper: create a Tab with a fixed id and specific content
function makeTab(id: string, content: import('../types/tab').PaneContent, opts?: { pinned?: boolean; locked?: boolean }): Tab {
  const tab = createTab(content, { pinned: opts?.pinned })
  return { ...tab, id, locked: opts?.locked ?? false }
}

const mockTabs: Tab[] = [
  makeTab('t1', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'dev001', mode: 'terminal', cachedName: '', tmuxInstance: '' }),
  makeTab('t2', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'cld001', mode: 'terminal', cachedName: '', tmuxInstance: '' }),
  makeTab('t3', { kind: 'dashboard' }),
]

const pinnedTabs: Tab[] = [
  makeTab('p1', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'aaa001', mode: 'terminal', cachedName: '', tmuxInstance: '' }, { pinned: true }),
  makeTab('t1', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'bbb001', mode: 'terminal', cachedName: '', tmuxInstance: '' }),
  makeTab('t2', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'ccc001', mode: 'terminal', cachedName: '', tmuxInstance: '' }),
]

describe('TabBar', () => {
  it('renders all tabs', () => {
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    // Session tabs show sessionCode as fallback label (no session store data).
    // Each label appears twice per tab: visible span + HoverTooltip sibling.
    expect(screen.getAllByText('dev001')).toHaveLength(2)
    expect(screen.getAllByText('cld001')).toHaveLength(2)
    expect(screen.getAllByText('Dashboard')).toHaveLength(2)
  })

  it('highlights active tab', () => {
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    // First match is the visible span; either is inside the same tab root.
    const activeTab = screen.getAllByText('dev001')[0].closest('[role="tab"]')!
    expect(activeTab.className).toContain('text-white')
  })

  it('calls onSelectTab on click', () => {
    const onSelect = vi.fn()
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} onSelectTab={onSelect} />)
    fireEvent.click(screen.getAllByText('cld001')[0])
    expect(onSelect).toHaveBeenCalledWith('t2')
  })

  it('calls onCloseTab on close button click', () => {
    const onClose = vi.fn()
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} onCloseTab={onClose} />)
    const closeButtons = screen.getAllByTitle('Close tab')
    fireEvent.click(closeButtons[0])
    expect(onClose).toHaveBeenCalledWith('t1')
  })

  it('renders pinned tabs as icon-only with HoverTooltip label', () => {
    const { container } = render(<TabBar tabs={pinnedTabs} activeTabId="t1" {...defaultHandlers} />)
    // Pinned tab no longer uses native title attr — label comes via HoverTooltip,
    // which portals its role="tooltip" element to document.body (NOT inside the tab
    // subtree). Scope by accessible name to the target pinned tab's tooltip.
    const tooltip = screen.getByRole('tooltip', { name: 'aaa001' })
    expect(tooltip).toBeInTheDocument()
    expect(tooltip.textContent).toBe('aaa001')
    // Pinned tab should not render the label as a visible (non-tooltip) text node
    // inside the button — only the icon + the (visually hidden until hover) tooltip.
    const pinnedRoot = container.querySelector('[data-tab-id="p1"]')!
    expect(pinnedRoot.querySelector('span.overflow-hidden')).toBeNull()
  })

  it('renders normal tabs with label', () => {
    render(<TabBar tabs={pinnedTabs} activeTabId="t1" {...defaultHandlers} />)
    // Each label appears twice per tab: visible span + HoverTooltip sibling.
    expect(screen.getAllByText('bbb001')).toHaveLength(2)
    expect(screen.getAllByText('ccc001')).toHaveLength(2)
  })

  it('locked tab hides close button', () => {
    const lockedTabs: Tab[] = [
      makeTab('t1', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'xxx001', mode: 'terminal', cachedName: '', tmuxInstance: '' }, { locked: true }),
    ]
    render(<TabBar tabs={lockedTabs} activeTabId="t1" {...defaultHandlers} />)
    expect(screen.queryByTitle('Close tab')).not.toBeInTheDocument()
  })

  it('shows lock icon on locked non-pinned tab', () => {
    const lockedTabs: Tab[] = [
      makeTab('t1', { kind: 'tmux-session', hostId: 'test-host', sessionCode: 'xxx001', mode: 'terminal', cachedName: '', tmuxInstance: '' }, { locked: true }),
    ]
    render(<TabBar tabs={lockedTabs} activeTabId="t1" {...defaultHandlers} />)
    // Label appears twice per tab: visible span + HoverTooltip sibling.
    expect(screen.getAllByText('xxx001')).toHaveLength(2)
    // Lock icon rendered — verify SVG with Lock's presence
    const tabBtn = screen.getAllByText('xxx001')[0].closest('[role="tab"]')!
    const svgs = tabBtn.querySelectorAll('svg')
    // Should have at least 2 SVGs: tab icon + lock icon
    expect(svgs.length).toBeGreaterThanOrEqual(2)
  })

  it('activates tab on Enter key', () => {
    const onSelect = vi.fn()
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} onSelectTab={onSelect} />)
    const tab = screen.getAllByText('cld001')[0].closest('[role="tab"]')!
    fireEvent.keyDown(tab, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('t2')
  })

  it('close button is a real <button> element', () => {
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    const closeBtn = screen.getAllByTitle('Close tab')[0]
    expect(closeBtn.tagName).toBe('BUTTON')
  })

  it('calls onAddTab on + button', () => {
    const onAdd = vi.fn()
    render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} onAddTab={onAdd} />)
    fireEvent.click(screen.getByTitle('New tab'))
    expect(onAdd).toHaveBeenCalled()
  })

  it('shows separator between pinned and normal zones', () => {
    const { container } = render(<TabBar tabs={pinnedTabs} activeTabId="t1" {...defaultHandlers} />)
    const separator = container.querySelector('.bg-border-default')
    expect(separator).toBeInTheDocument()
  })

  it('no pinned-zone separator when no pinned tabs', () => {
    const { container } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    // No pinned/normal zone divider (h-4 height, distinct from tab separators which are h-3.5)
    const zoneDividers = container.querySelectorAll('.w-px.h-4.bg-border-default')
    expect(zoneDividers.length).toBe(0)
  })

  it('lets normal tabs shrink before the scroller overflows', () => {
    const { container } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    const scroller = container.querySelector<HTMLElement>('.overflow-x-auto.scrollbar-hide')!
    // The tabs are the scroller's own items, and what holds it takes their width at most and gives way below it.
    expect(container.querySelector('[data-tab-id="t1"]')!.parentElement).toBe(scroller)
    expect(scroller.parentElement).toHaveClass('min-w-0')
    expect(scroller.parentElement).not.toHaveClass('flex-1')
  })

  it('keeps the "+" out of what scrolls and of what the arrows cover (#4501)', () => {
    scrollOverflowState.canScrollRight = true
    const { container } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    const plus = screen.getByTitle('New tab')
    expect(container.querySelector('.overflow-x-auto')).not.toContainElement(plus)
    expect(screen.getByTestId('tab-scroll-right-fade').parentElement).not.toContainElement(plus)
    expect(plus).toHaveClass('flex-shrink-0')
    // Room inside the scroller for the last tab's unread pip, and for the arrows when a tab is scrolled to.
    expect(container.querySelector('.overflow-x-auto')).toHaveClass('pr-1', 'scroll-pl-[min(2rem,50%-42px)]', 'scroll-pr-[min(2rem,50%-38px)]')
  })

  it('has the arrows looked at again when the tabs change, not on a redraw (#4510)', () => {
    const last = () => scrollOverflowState.content.at(-1)
    const { rerender } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    const first = last()
    expect(first).toBeDefined()
    rerender(<TabBar tabs={mockTabs} activeTabId="t2" {...defaultHandlers} />)
    expect(last()).toBe(first)
    rerender(<TabBar tabs={mockTabs.slice(0, 2)} activeTabId="t2" {...defaultHandlers} />)
    expect(last()).not.toBe(first)
  })

  describe('the active tab comes into view (#4501)', () => {
    const into = vi.fn(function (this: Element) { return this.getAttribute('data-tab-id') })
    const seen = () => into.mock.results.map((r) => r.value)
    beforeEach(() => { into.mockClear(); Element.prototype.scrollIntoView = into as never })
    afterEach(() => { delete (Element.prototype as Partial<Element>).scrollIntoView })

    it('once when the bar appears and once for each change, pinned tabs included', () => {
      const { rerender } = render(<TabBar tabs={pinnedTabs} activeTabId="t1" {...defaultHandlers} />)
      expect(seen()).toEqual(['t1'])
      expect(into).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' })
      rerender(<TabBar tabs={pinnedTabs} activeTabId="p1" {...defaultHandlers} />)
      expect(seen()).toEqual(['t1', 'p1'])
    })

    it('when it is drawn later than it is chosen, and when pinning moves it to the other zone', () => {
      const [p1, t1, t2] = pinnedTabs
      const { rerender } = render(<TabBar tabs={[p1, t1]} activeTabId="t2" {...defaultHandlers} />)
      expect(seen()).toEqual([])
      rerender(<TabBar tabs={[p1, t1, t2]} activeTabId="t2" {...defaultHandlers} />)
      expect(seen()).toEqual(['t2'])
      rerender(<TabBar tabs={[p1, { ...t2, pinned: true }, t1]} activeTabId="t2" {...defaultHandlers} />)
      expect(seen()).toEqual(['t2', 't2'])
    })

    it('whatever characters its id has', () => {
      render(<TabBar tabs={[{ ...mockTabs[0], id: 'a"b\\c' }]} activeTabId={'a"b\\c'} {...defaultHandlers} />)
      expect(seen()).toEqual(['a"b\\c'])
    })

    it('not on a redraw, so it never fights the person scrolling', () => {
      const { rerender } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
      rerender(<TabBar tabs={[...mockTabs]} activeTabId="t1" {...defaultHandlers} />)
      expect(seen()).toEqual(['t1'])
    })
  })

  // jsdom has no layout: these hold the classes and widths that a narrow bar needs (#4376), the pixels were measured in a real window.
  describe('a narrow bar with pinned tabs', () => {
    const zones = (props: Partial<React.ComponentProps<typeof TabBar>>) => {
      const { container } = render(<TabBar tabs={pinnedTabs} activeTabId="t1" {...defaultHandlers} {...props} />)
      const pinned = container.querySelector('[data-tab-id="p1"]')?.parentElement
      const normal = [...container.querySelectorAll<HTMLElement>('.overflow-x-auto')].at(-1)!.parentElement!.parentElement!
      return { pinned, normal }
    }

    it('scrolls the pinned zone instead of pushing the rest out', () => {
      const { pinned } = zones({})
      expect(pinned).toHaveClass('min-w-0', 'overflow-x-auto', 'scrollbar-hide')
    })

    it('keeps the room of one tab and the "+"', () => {
      expect(zones({}).normal.style.minWidth).toBe('111px')
    })

    it('keeps the room of the "+" alone when every tab is pinned', () => {
      expect(zones({ tabs: [pinnedTabs[0]] }).normal.style.minWidth).toBe('28px')
    })

    it('keeps no room for a "+" the watcher row does not have', () => {
      expect(zones({ fixed: true }).normal.style.minWidth).toBe('83px')
    })

    it('leaves a bar without pinned tabs as it was', () => {
      expect(zones({ tabs: mockTabs }).normal.style.minWidth).toBe('')
    })
  })

  it('renders right scroll control with a fade area and opaque button', () => {
    scrollOverflowState.canScrollRight = true

    const { container } = render(<TabBar tabs={mockTabs} activeTabId="t1" {...defaultHandlers} />)
    const fade = container.querySelector('[data-testid="tab-scroll-right-fade"]')!
    const gradient = container.querySelector('[data-testid="tab-scroll-right-gradient"]')!
    const button = fade.querySelector('button')!

    expect(fade.className).toContain('w-16')
    expect(fade.className).toContain('pointer-events-none')
    expect(gradient.className).toContain('bg-gradient-to-r')
    expect(gradient.className).toContain('from-transparent')
    expect(gradient.className).toContain('to-surface-secondary')
    expect(button.className).toContain('bg-surface-secondary')
    expect(button.className).toContain('pointer-events-auto')
  })
})
