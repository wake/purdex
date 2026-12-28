import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import {
  readSidebar, toggleSidebarTab, openSidebarTab, restoreSidebarTab, collapseSidebar, rebindSidebar,
  setSidebarScroll, setSidebarList, forgetSidebar, useSidebar,
} from './sidebar-memory'

const P = 'pane-1'
const B1 = 'h\0s1'
const B2 = 'h\0s2'

beforeEach(() => { forgetSidebar(P) })

describe('sidebar-memory', () => {
  it('toggle opens, collapses on the same tab, switches on another', () => {
    toggleSidebarTab(P, B1, 'prompts')
    expect(readSidebar(P, B1).tab).toBe('prompts')
    toggleSidebarTab(P, B1, 'search')
    expect(readSidebar(P, B1).tab).toBe('search')
    toggleSidebarTab(P, B1, 'search')
    expect(readSidebar(P, B1).tab).toBeNull()
  })

  it('setSidebarScroll changes only that tab', () => {
    openSidebarTab(P, B1, 'prompts')
    setSidebarScroll(P, 'prompts', 120)
    setSidebarScroll(P, 'search', 7)
    expect(readSidebar(P, B1).scroll).toEqual({ prompts: 120, search: 7 })
    setSidebarScroll(P, 'prompts', 5)
    expect(readSidebar(P, B1).scroll).toEqual({ prompts: 5, search: 7 })
  })

  it('rebind keeps the tab, drops scroll and lists', () => {
    openSidebarTab(P, B1, 'search')
    setSidebarScroll(P, 'search', 50)
    setSidebarList(P, B1, 'search', { cursor: 'x' })
    rebindSidebar(P, B2)
    const s = readSidebar(P, B2)
    expect(s.tab).toBe('search')
    expect(s.scroll).toEqual({})
    expect(s.lists).toEqual({})
  })

  it('a state of another binding reads as the default', () => {
    openSidebarTab(P, B1, 'prompts')
    expect(readSidebar(P, B2).tab).toBeNull()
  })

  it('forget returns the default', () => {
    openSidebarTab(P, B1, 'prompts')
    setSidebarScroll(P, 'prompts', 9)
    forgetSidebar(P)
    const s = readSidebar(P, B1)
    expect(s.tab).toBeNull()
    expect(s.scroll).toEqual({})
  })

  it('open with remember, then restore, goes back to the previous tab', () => {
    openSidebarTab(P, B1, 'prompts')
    openSidebarTab(P, B1, 'search', { remember: true })
    expect(readSidebar(P, B1).tab).toBe('search')
    restoreSidebarTab(P, B1)
    expect(readSidebar(P, B1).tab).toBe('prompts')
    restoreSidebarTab(P, B1) // nothing remembered any more: unchanged
    expect(readSidebar(P, B1).tab).toBe('prompts')
  })

  it('a late list for the old conversation is dropped after rebind', () => {
    openSidebarTab(P, B1, 'prompts')
    rebindSidebar(P, B2)
    setSidebarList(P, B1, 'prompts', ['old'])
    expect(readSidebar(P, B2).lists.prompts).toBeUndefined()
  })

  it('a list written after forget does not create a state', () => {
    openSidebarTab(P, B1, 'prompts')
    forgetSidebar(P)
    setSidebarList(P, B1, 'prompts', ['late'])
    expect(readSidebar(P, B1).tab).toBeNull()
    expect(readSidebar(P, B1).lists).toEqual({})
  })

  it('a written list reaches a mounted useSidebar as a new snapshot', () => {
    openSidebarTab(P, B1, 'prompts')
    const { result } = renderHook(() => useSidebar(P, B1))
    const before = result.current
    act(() => setSidebarList(P, B1, 'prompts', ['new']))
    expect(result.current).not.toBe(before)
    expect(result.current.lists.prompts).toEqual(['new'])
  })

  it('collapse sets tab to null', () => {
    openSidebarTab(P, B1, 'prompts')
    collapseSidebar(P, B1)
    expect(readSidebar(P, B1).tab).toBeNull()
  })

  it('useSidebar notifies on change, not on a no-op', () => {
    const seen = vi.fn()
    const { result } = renderHook(() => { const s = useSidebar(P, B1); seen(s); return s })
    act(() => openSidebarTab(P, B1, 'prompts'))
    expect(result.current.tab).toBe('prompts')
    const n = seen.mock.calls.length
    act(() => openSidebarTab(P, B1, 'prompts'))
    act(() => setSidebarScroll(P, 'prompts', 3)) // scrolling does not notify
    expect(seen.mock.calls.length).toBe(n)
  })
})
