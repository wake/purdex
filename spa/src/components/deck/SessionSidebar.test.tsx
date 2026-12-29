import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react'
import { SessionSidebar } from './SessionSidebar'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { clearAllFinds, closeFind, findKey, patchFind, readFind, requestFind } from '../../lib/conversations/find-memory'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { clearAllPanels, closePanel, openPanel, readPanel } from '../../lib/conversations/panel-memory'
import { forgetSidebar, readSidebar, openSidebarTab, setSidebarList, setSidebarScroll } from '../../lib/conversations/sidebar-memory'
import type { SidebarTab } from '../../lib/conversations/sidebar-memory'
import type { SidebarContentProps } from '../../lib/conversations/sidebar-tabs'
import { PaneIdentityContext } from '../../hooks/useActivationFocus'
import { useDeckTypeStore } from '../../stores/useDeckTypeStore'
import { useTabStore } from '../../stores/useTabStore'
import { createTab } from '../../types/tab'
import { SidebarSlotContext } from '../sidebar-slot'

const ids = vi.hoisted(() => ({ value: ['prompts', 'search'] as SidebarTab[] | null }))
// `ids.value = null` asks the real module, so the capability rule is checked through the sidebar.
vi.mock('../../lib/conversations/sidebar-tabs', async (orig) => {
  const actual = await orig<typeof import('../../lib/conversations/sidebar-tabs')>()
  return {
  useSidebarTabIds: (hostId: string) => ids.value ?? actual.useSidebarTabIds(hostId),
  SIDEBAR_CONTENT: {
    prompts: (p: SidebarContentProps) => <div data-testid="content-prompts" data-narrow={String(p.narrow)}><input data-testid="field" /><button type="button" data-testid="row">row</button></div>,
    search: () => <div data-testid="content-search" />,
  },
  }
})

const P = 'pane-x'
const B1 = 'h\0s1'
const B2 = 'h\0s2'
const el = <div data-testid="chat">chat</div>
const mount = (width = 1000, binding = B1, visible = true) => (
  <SessionSidebar paneKey={P} binding={binding} hostId="h" sessionId="s1" visible={visible} widthOverride={width}>{el}</SessionSidebar>
)
const icon = (name: string) => screen.getByRole('button', { name })
const PROMPTS = useI18nStore.getState().t('sidebar.prompts')
const SEARCH = useI18nStore.getState().t('room.search.placeholder')
const rail = () => screen.queryByRole('navigation')
const aside = () => screen.queryByTestId('session-sidebar-content')

beforeEach(() => {
  ids.value = ['prompts', 'search']
  useLayoutStore.setState({ sessionSidebarHidden: false, sessionSidebarWidth: 280 })
  clearAllPanels(); forgetSidebar(P); clearAllFinds()
})
afterEach(cleanup)

describe('SessionSidebar', () => {
  it('no tabs, or hidden: no rail and no content, and the chat node is the SAME element as when shown', () => {
    openSidebarTab(P, B1, 'prompts')
    const { rerender } = render(mount())
    const chat = screen.getByTestId('chat')
    expect(rail()).not.toBeNull()
    expect(aside()).not.toBeNull()
    act(() => useLayoutStore.setState({ sessionSidebarHidden: true }))
    expect(rail()).toBeNull(); expect(aside()).toBeNull()
    expect(screen.getByTestId('chat')).toBe(chat)
    act(() => useLayoutStore.setState({ sessionSidebarHidden: false }))
    ids.value = []
    rerender(mount())
    expect(rail()).toBeNull(); expect(aside()).toBeNull()
    expect(screen.getByTestId('chat')).toBe(chat)
  })

  it('a host that does not declare conversations.prompts.v1 has no prompts icon', () => {
    ids.value = null
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.v1'] } } } as never)
    render(mount())
    expect(screen.queryByRole('button', { name: PROMPTS })).toBeNull()
    act(() => useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.prompts.v1'] } } } as never))
    expect(icon(PROMPTS)).toBeTruthy()
    useNexHostStore.setState({ byHost: {} })
  })

  it('a click opens a tab (aria-pressed), the same click collapses it, the rail stays', () => {
    render(mount())
    expect(aside()).toBeNull()
    fireEvent.click(icon(PROMPTS))
    expect(icon(PROMPTS).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('content-prompts')).toBeTruthy()
    fireEvent.click(icon(PROMPTS))
    expect(aside()).toBeNull()
    expect(icon(PROMPTS).getAttribute('aria-pressed')).toBe('false')
    expect(rail()).not.toBeNull()
  })

  it('docks at 668 and 667 alike: a sibling of the chat column, no scrim, chat not inert; narrow flips at 668', () => {
    for (const [w, narrow] of [[668, 'false'], [667, 'true']] as const) {
      openSidebarTab(P, B1, 'prompts')
      render(mount(w))
      const content = aside()!
      const chatCol = screen.getByTestId('chat').parentElement!
      expect(content.parentElement).toBe(chatCol.parentElement)
      expect(chatCol.hasAttribute('inert')).toBe(false)
      expect(screen.queryByTestId('split-scrim')).toBeNull()
      expect(screen.getByTestId('content-prompts').dataset.narrow).toBe(narrow)
      cleanup()
    }
  })

  it('while the existing panel is open: no content, no lit icon; closing it brings the same tab back', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    expect(aside()).not.toBeNull()
    act(() => openPanel(P, B1, { kind: 'changes' }))
    expect(aside()).toBeNull()
    expect(icon(PROMPTS).getAttribute('aria-pressed')).toBe('false')
    act(() => closePanel(P))
    expect(screen.getByTestId('content-prompts')).toBeTruthy()
  })

  it('a rail click with the existing panel open closes it and shows that tab', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    act(() => openPanel(P, B1, { kind: 'changes' }))
    fireEvent.click(icon(PROMPTS))
    expect(readPanel(P)).toBeUndefined()
    expect(screen.getByTestId('content-prompts')).toBeTruthy()
    expect(readSidebar(P, B1).tab).toBe('prompts')
  })

  it('Esc in the content collapses; not from a text field; not when already defaultPrevented', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    fireEvent.keyDown(screen.getByTestId('field'), { key: 'Escape' })
    expect(readSidebar(P, B1).tab).toBe('prompts')
    const stop = (e: KeyboardEvent) => e.preventDefault()
    const c = screen.getByTestId('content-prompts')
    c.addEventListener('keydown', stop)
    fireEvent.keyDown(c, { key: 'Escape' })
    c.removeEventListener('keydown', stop)
    expect(readSidebar(P, B1).tab).toBe('prompts')
    fireEvent.keyDown(c, { key: 'Escape' })
    expect(readSidebar(P, B1).tab).toBeNull()
  })

  it('a new binding keeps the tab and zeroes the scroll', () => {
    openSidebarTab(P, B1, 'search')
    const { rerender } = render(mount())
    setSidebarScroll(P, 'search', 90)
    rerender(mount(1000, B2))
    expect(readSidebar(P, B2).tab).toBe('search')
    expect(readSidebar(P, B2).scroll).toEqual({})
    expect(screen.getByTestId('session-sidebar-scroll').scrollTop).toBe(0)
  })

  it('unmount and mount again: the tab and the scroll are back', () => {
    render(mount())
    fireEvent.click(icon(SEARCH))
    const box = screen.getByTestId('session-sidebar-scroll')
    box.scrollTop = 120
    fireEvent.scroll(box)
    cleanup()
    render(mount())
    expect(screen.getByTestId('content-search')).toBeTruthy()
    expect(screen.getByTestId('session-sidebar-scroll').scrollTop).toBe(120)
  })
})

describe('SessionSidebar width', () => {
  const stored = () => useLayoutStore.getState().sessionSidebarWidth
  const drawn = () => aside()!.style.width
  const handle = () => screen.getByTestId('resize-hit')
  // The handle is on the left edge: the pointer going left widens.
  const down = () => fireEvent.mouseDown(handle(), { clientX: 500 })
  const moveBy = (dx: number) => fireEvent.mouseMove(document, { clientX: 500 - dx })
  const up = () => fireEvent.mouseUp(document)
  const open = (width = 2000) => { openSidebarTab(P, B1, 'prompts'); return render(mount(width)) }

  it('the drawn width follows the drag, the store only the release', () => {
    open()
    down(); moveBy(50)
    expect(drawn()).toBe('330px')
    expect(stored()).toBe(280)
    up()
    expect(stored()).toBe(330)
    expect(drawn()).toBe('330px')
  })

  it.each([[1000, '600px', 600], [-1000, '120px', 120]])('a drag by %i stops at %s', (dx, css, saved) => {
    open()
    down(); moveBy(dx)
    expect(drawn()).toBe(css)
    up()
    expect(stored()).toBe(saved)
  })

  it('unmounted mid-drag (the tab collapses): nothing is written, and it opens again at the stored width', () => {
    open()
    down(); moveBy(50)
    act(() => openPanel(P, B1, { kind: 'changes' }))
    up()
    expect(stored()).toBe(280)
    act(() => closePanel(P))
    expect(drawn()).toBe('280px')
  })

  it('a narrow pane draws less than the stored width, and dragging outwards there writes nothing', () => {
    useLayoutStore.setState({ sessionSidebarWidth: 600 })
    open(668)
    expect(drawn()).toBe('280px')
    const write = vi.spyOn(useLayoutStore.getState(), 'setSessionSidebarWidth')
    down(); moveBy(200); up()
    expect(write).not.toHaveBeenCalled()
    expect(stored()).toBe(600)
  })

  it('the pane shrinks mid-drag: drawn within it at once, and the chosen width is what is remembered', () => {
    const { rerender } = open(1000)
    down(); moveBy(270)
    expect(drawn()).toBe('550px')
    rerender(mount(800))
    expect(drawn()).toBe('412px')
    up()
    expect([drawn(), stored()]).toEqual(['412px', 550])
  })

  it('the pane shrinks mid-drag and the pointer goes on outwards: nothing drawn moved, so nothing is written', () => {
    useLayoutStore.setState({ sessionSidebarWidth: 600 })
    const { rerender } = open(800)
    down()
    rerender(mount(668))
    expect(drawn()).toBe('280px')
    moveBy(1); up()
    expect(stored()).toBe(600)
    // inwards does move it, from what is drawn
    down(); moveBy(-30); up()
    expect(stored()).toBe(250)
  })

  it('an outward move already at the limit, then a shrink, then outwards again: still nothing is written', () => {
    useLayoutStore.setState({ sessionSidebarWidth: 600 })
    const { rerender } = open(800)
    down(); moveBy(5)
    rerender(mount(668))
    moveBy(6); up()
    expect(stored()).toBe(600)
  })

  it('narrow is judged with the drawn width', () => {
    useLayoutStore.setState({ sessionSidebarWidth: 120 })
    open(508)
    expect(screen.getByTestId('content-prompts').dataset.narrow).toBe('false')
    cleanup()
    open(507)
    expect(screen.getByTestId('content-prompts').dataset.narrow).toBe('true')
  })

  it.each([[50, '330px', 330], [0, '500px', 500]])('another window writes mid-drag (moved %i): the draft is drawn, then %s', (dx, css, saved) => {
    open()
    down(); moveBy(dx)
    act(() => useLayoutStore.setState({ sessionSidebarWidth: 500 }))
    expect(drawn()).toBe(`${280 + dx}px`)
    up()
    expect(drawn()).toBe(css)
    expect(stored()).toBe(saved)
  })
})

describe('SessionSidebar Esc and the focus', () => {
  it('Esc from inside the content moves the focus to that tab’s rail icon', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    screen.getByTestId('row').focus()
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Escape' })
    expect(aside()).toBeNull()
    expect(document.activeElement).toBe(icon(PROMPTS))
  })

  it('does not take the focus when it is not in the content', () => {
    openSidebarTab(P, B1, 'prompts')
    render(<><button type="button">outside</button>{mount()}</>)
    screen.getByRole('button', { name: 'outside' }).focus()
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Escape' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'outside' }))
  })
})

// Spec 2026-12-30 §3: a lone pane's sidebar draws into the slot beside the tab bar (TabArea provides it).
describe('SessionSidebar in the slot', () => {
  const lone = { ...createTab({ kind: 'dashboard' }), id: 'tab-1' }
  const split = { ...lone, layout: { type: 'split' as const, id: 's', direction: 'h' as const, sizes: [50, 50], children: [lone.layout, lone.layout] } }
  let slot: HTMLDivElement
  const inSlot = (visible = true, tabId = 'tab-1') => (
    <SidebarSlotContext.Provider value={slot}>
      <PaneIdentityContext.Provider value={{ tabId, paneId: P }}>{mount(1000, B1, visible)}</PaneIdentityContext.Provider>
    </SidebarSlotContext.Provider>
  )
  const gap = () => screen.queryByTestId('session-sidebar-gap')
  beforeEach(() => {
    slot = document.body.appendChild(document.createElement('div'))
    useTabStore.setState({ tabs: { 'tab-1': lone } } as never)
  })
  afterEach(() => { cleanup(); slot.remove(); useDeckTypeStore.setState({ fontSize: null }) })

  it('content and rail stand in the slot; the pane keeps a gap of the same width that cannot be focused', () => {
    openSidebarTab(P, B1, 'prompts')
    render(inSlot())
    expect(slot.contains(aside())).toBe(true)
    expect(slot.contains(rail())).toBe(true)
    expect(gap()!.style.width).toBe('308px')
    expect(gap()!.getAttribute('aria-hidden')).toBe('true')
    expect(gap()!.tabIndex).toBe(-1)
    act(() => useLayoutStore.setState({ sessionSidebarWidth: 400 }))
    expect(gap()!.style.width).toBe('428px')
    fireEvent.click(icon(PROMPTS))
    expect(gap()!.style.width).toBe('28px')
    act(() => useLayoutStore.setState({ sessionSidebarHidden: true }))
    expect(gap()!.style.width).toBe('0px')
    expect(slot.childElementCount).toBe(0)
  })

  it('behind the front it keeps the gap and draws nothing', () => {
    openSidebarTab(P, B1, 'prompts')
    render(inSlot(false))
    expect(slot.childElementCount).toBe(0)
    expect(aside()).toBeNull()
    expect(gap()!.style.width).toBe('308px')
  })

  it.each([['a split tab', () => split], ['an unknown tab', () => undefined]])('%s keeps it in the pane', (_n, tab) => {
    useTabStore.setState({ tabs: { 'tab-1': tab() } } as never)
    openSidebarTab(P, B1, 'prompts')
    render(inSlot())
    expect(slot.childElementCount).toBe(0)
    expect(gap()).toBeNull()
    expect(screen.getByTestId('session-sidebar-frame').contains(aside())).toBe(true)
  })

  it('hidden and shown again (a kept-alive tab): the scroll place is put back', () => {
    openSidebarTab(P, B1, 'search')
    setSidebarScroll(P, 'search', 90)
    const { rerender } = render(inSlot())
    rerender(inSlot(false))
    rerender(inSlot(true))
    expect(screen.getByTestId('session-sidebar-scroll').scrollTop).toBe(90)
  })

  it('put back into a list that is shorter now: the browser clamps it, and the remembered place is not lost', () => {
    openSidebarTab(P, B1, 'search')
    setSidebarScroll(P, 'search', 90)
    let top = 0
    const spy = vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((v: number) => { top = Math.min(v, 40) })
    const get = vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => top)
    render(inSlot())
    const box = screen.getByTestId('session-sidebar-scroll')
    fireEvent.scroll(box) // the event of the clamped restore itself
    expect(readSidebar(P, B1).scroll.search).toBe(90)
    top = 30 // the reader
    fireEvent.scroll(box)
    expect(readSidebar(P, B1).scroll.search).toBe(30)
    top = 40 // back to where the restore stood, by the reader
    fireEvent.scroll(box)
    expect(readSidebar(P, B1).scroll.search).toBe(40)
    spy.mockRestore(); get.mockRestore()
  })

  it('leaving the front it lets go of the focus and the selection in the slot, and of nothing outside', () => {
    openSidebarTab(P, B1, 'prompts')
    const { rerender } = render(inSlot())
    screen.getByTestId('field').focus()
    document.getSelection()!.selectAllChildren(screen.getByTestId('content-prompts'))
    rerender(inSlot(false))
    expect(document.activeElement).toBe(document.body)
    expect(document.getSelection()!.rangeCount).toBe(0)
    rerender(inSlot(true))
    const outside = document.body.appendChild(document.createElement('div'))
    outside.textContent = 'outside'
    document.getSelection()!.selectAllChildren(outside)
    rerender(inSlot(false))
    expect(document.getSelection()!.rangeCount).toBe(1)
    outside.remove()
  })

  it('the pane’s type size reaches into the slot', () => {
    useDeckTypeStore.setState({ fontSize: 17 })
    openSidebarTab(P, B1, 'prompts')
    render(inSlot())
    expect((slot.firstElementChild as HTMLElement).style.getPropertyValue('--deck-font-size')).toBe('17px')
  })
})

// Spec §4.4: the search tab and the ⌘F bar open and close together.
describe('SessionSidebar and the ⌘F bar', () => {
  const F = findKey(P, 's1')
  const SEARCH = useI18nStore.getState().t('room.search.placeholder')
  const tab = () => readSidebar(P, B1).tab
  const cmdF = () => act(() => requestFind(F))
  const closeBar = () => act(() => closeFind(F))

  it('the search icon opens the tab and the bar, and asks the bar for the focus', () => {
    render(mount())
    fireEvent.click(icon(SEARCH))
    expect(tab()).toBe('search')
    expect(screen.getByTestId('content-search')).toBeTruthy()
    expect(readFind(F)).toMatchObject({ open: true, focus: 1 })
    fireEvent.click(icon(SEARCH))
    expect(tab()).toBeNull()
    expect(readFind(F)).toMatchObject({ open: true, focus: 1 })
  })

  it('the search icon with the existing panel open closes it, opens the tab and the bar', () => {
    render(mount())
    act(() => openPanel(P, B1, { kind: 'changes' }))
    fireEvent.click(icon(SEARCH))
    expect(readPanel(P)).toBeUndefined()
    expect(tab()).toBe('search')
    expect(readFind(F).open).toBe(true)
  })

  it('the bar opening (⌘F) opens the search tab', () => {
    render(mount())
    cmdF()
    expect(tab()).toBe('search')
  })

  it.each([
    ['a narrow pane', () => mount(667)],
    ['a hidden sidebar', () => { useLayoutStore.setState({ sessionSidebarHidden: true }); return mount() }],
    ['a host without the search capability', () => { ids.value = ['prompts']; return mount() }],
  ])('⌘F leaves the sidebar alone in %s', (_n, make) => {
    render(make())
    cmdF()
    expect(tab()).toBeNull()
  })

  it('⌘F with the existing panel open leaves the sidebar memory alone, and closing the panel shows my messages', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    act(() => openPanel(P, B1, { kind: 'changes' }))
    cmdF()
    expect(tab()).toBe('prompts')
    act(() => closePanel(P))
    expect(screen.getByTestId('content-prompts')).toBeTruthy()
  })

  it('closing the bar goes back to my messages when they were open', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    cmdF()
    expect(tab()).toBe('search')
    closeBar()
    expect(tab()).toBe('prompts')
  })

  it('closing the bar collapses the search tab when nothing was open before it', () => {
    render(mount())
    cmdF()
    closeBar()
    expect(tab()).toBeNull()
  })

  it('opened by its icon, the tab still goes back to what was open before', () => {
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    fireEvent.click(icon(SEARCH))
    closeBar()
    expect(tab()).toBe('prompts')
  })

  it('closing the bar leaves another tab the reader went to', () => {
    render(mount())
    cmdF()
    fireEvent.click(icon(PROMPTS))
    closeBar()
    expect(tab()).toBe('prompts')
  })

  // The search tab's list goes with its word, also while the tab is not drawn.
  const LIST = { key: 'needle' }
  const searched = () => readSidebar(P, B1).lists.search
  const withList = (open: SidebarTab) => {
    requestFind(F)
    patchFind(F, { query: 'needle' })
    openSidebarTab(P, B1, open)
    setSidebarList(P, B1, 'search', LIST)
    render(mount())
  }

  it.each([
    ['the bar closes', () => closeFind(F)],
    ['the word changes', () => patchFind(F, { query: 'other' })],
  ])('while the search tab is not drawn, its list is dropped when %s', (_n, change) => {
    withList('prompts')
    act(change)
    expect(searched()).toBeUndefined()
  })

  it('while not drawn, a change the search does not see keeps the list', () => {
    withList('prompts')
    act(() => patchFind(F, { query: 'needle ' }))
    expect(searched()).toBe(LIST)
    act(() => patchFind(F, { query: 'other' }))
    expect(searched()).toBeUndefined()
  })

  it('the same word through another tab and back keeps the list', () => {
    withList('search')
    act(() => openSidebarTab(P, B1, 'prompts'))
    act(() => openSidebarTab(P, B1, 'search'))
    expect(searched()).toBe(LIST)
  })

  it('while the search tab is drawn a new word is its own business', () => {
    withList('search')
    act(() => patchFind(F, { query: 'other' }))
    expect(searched()).toBe(LIST)
  })

  it('a bar found open on mount keeps the list', () => {
    withList('prompts')
    expect(searched()).toBe(LIST)
  })

  it('a bar that was already open when the sidebar mounts opens nothing', () => {
    requestFind(F)
    openSidebarTab(P, B1, 'prompts')
    render(mount())
    expect(tab()).toBe('prompts')
  })
})
