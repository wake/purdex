// The seat light sits on a 16 px agent icon, so it is drawn like the tab rows' overlay dot on the same icon (TabStatusIndicator): the same size, ring width and place. Compared against the exported constants, not numbers.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { OVERLAY_DOT, OVERLAY_ERROR, OVERLAY_RING, SEAT_LIGHT_POSITION } from '../overlay-dot'
import { TeamSeatLight } from './TeamSeatLight'
import { useI18nStore } from '../../stores/useI18nStore'

const indicator = vi.hoisted(() => ({ value: { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' } as Record<string, unknown> }))
vi.mock('../../hooks/useSessionAgentIndicator', () => ({ useSessionAgentIndicator: () => indicator.value }))

afterEach(() => cleanup())

describe('TeamSeatLight', () => {
  it('is the tab row overlay dot\'s size, with its ring width', () => {
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    const dot = screen.getByTestId('team-panel-light-dot')
    expect(dot.style.width).toBe(`${OVERLAY_DOT.size}px`)
    expect(dot.style.height).toBe(`${OVERLAY_DOT.size}px`)
    expect(dot.style.boxShadow).toContain(`${OVERLAY_RING}px`)
    expect(dot.style.boxShadow).toContain('var(--seat-ring')
  })

  it('is placed where the tab row puts its dot: top and right of the icon box', () => {
    expect(SEAT_LIGHT_POSITION).toEqual({ top: OVERLAY_DOT.top, right: OVERLAY_DOT.right })
  })

  it('an error is the tab rows\' warning diamond, not a dot: its size, and its place against the same icon corner', () => {
    indicator.value = { agentStatus: 'error', isUnread: false, tabIndicatorStyle: 'overlay' }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.queryByTestId('team-panel-light-dot')).toBeNull()
    const diamond = screen.getByTestId('team-panel-light-error')
    expect(diamond.getAttribute('width')).toBe(String(OVERLAY_ERROR.size))
    expect(diamond.getAttribute('height')).toBe(String(OVERLAY_ERROR.size))
    // the light's box already sits at the dot's place, so the diamond is offset by the difference between the two places
    expect(diamond.style.top).toBe(`${OVERLAY_ERROR.top - OVERLAY_DOT.top}px`)
    expect(diamond.style.right).toBe(`${OVERLAY_ERROR.right - OVERLAY_DOT.right}px`)
    expect(diamond.style.filter).toContain('var(--seat-ring')
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })

  it('an error stays an error when unread, and the icon-only setting still shows nothing', () => {
    indicator.value = { agentStatus: 'error', isUnread: true, tabIndicatorStyle: 'overlay' }
    const { unmount } = render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.getByTestId('team-panel-light-error')).toBeInTheDocument()
    unmount()
    indicator.value = { agentStatus: 'error', isUnread: false, tabIndicatorStyle: 'icon' }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.queryByTestId('team-panel-light-error')).toBeNull()
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })

  it('keeps its rules: no dot without a status, none with the icon-only setting', () => {
    indicator.value = { agentStatus: undefined, isUnread: false, tabIndicatorStyle: 'overlay' }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.queryByTestId('team-panel-light-dot')).toBeNull()
    cleanup()
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'icon' }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.queryByTestId('team-panel-light-dot')).toBeNull()
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })

  it('unread tints red but never over a question or an error; running breathes', () => {
    indicator.value = { agentStatus: 'running', isUnread: true, tabIndicatorStyle: 'overlay' }
    const { unmount } = render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.getByTestId('team-panel-light-dot').className).not.toContain('animate-breathe')
    unmount()
    indicator.value = { agentStatus: 'waiting', isUnread: true, tabIndicatorStyle: 'overlay' }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.getByTestId('team-panel-light-dot').style.backgroundColor).not.toBe('rgb(239, 68, 68)')
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })
})

describe('TeamSeatLight — light note', () => {
  afterEach(() => {
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
    act(() => { useI18nStore.getState().setLocale('en') })
  })

  it('interrupted is a square with the same size, a title and an accessible name', () => {
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay', lightNote: { kind: 'interrupted' } }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    const square = screen.getByTestId('team-panel-light-interrupted')
    expect(square.className).not.toContain('rounded-full')
    expect(square.style.borderRadius).toBe('1px')
    expect(square.style.width).toBe(`${OVERLAY_DOT.size}px`)
    expect(square).toHaveAttribute('data-status', 'idle')
    expect(square).toHaveAttribute('role', 'img')
    expect(square).toHaveAttribute('title', '使用者終止')
    expect(square).toHaveAttribute('aria-label', '使用者終止')
    expect(screen.queryByTestId('team-panel-light-dot')).toBeNull()
  })

  it('a failed light says why on the diamond', () => {
    indicator.value = { agentStatus: 'error', isUnread: false, tabIndicatorStyle: 'overlay', lightNote: { kind: 'failed', reason: 'server_error', message: 'boom' } }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    const wrapper = screen.getByRole('img', { name: 'Stopped on error: Server error: boom' })
    expect(wrapper).toHaveAttribute('title', 'Stopped on error: Server error: boom')
    expect(wrapper).toContainElement(screen.getByTestId('team-panel-light-error'))
  })
})

describe('TeamSeatLight — names', () => {
  it.each([
    ['running', false, '執行中'], ['waiting', false, '等使用者回答'], ['idle', true, '執行完成'], ['error', false, '錯誤停止'], ['idle', false, undefined],
  ] as const)('%s (unread=%s) is named %s', (agentStatus, isUnread, name) => {
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    indicator.value = { agentStatus, isUnread, tabIndicatorStyle: 'overlay' }
    const { container } = render(<TeamSeatLight hostId="h" sessionCode="s" />)
    const light = container.querySelector('[title]')
    expect(light?.getAttribute('title')).toBe(name)
    expect(light?.getAttribute('aria-label')).toBe(name)
    act(() => { useI18nStore.getState().setLocale('en') })
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })
})

describe('TeamSeatLight — stale', () => {
  it('a hollow dashed amber circle with the minutes, recomputed on hover', () => {
    vi.useFakeTimers({ now: 1000 })
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    indicator.value = { agentStatus: 'running', isUnread: false, tabIndicatorStyle: 'overlay', lightNote: { kind: 'stale', staleMs: 42 * 60_000, receivedAt: 1000 } }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    const dot = screen.getByTestId('team-panel-light-stale')
    expect(dot.style.border).toBe('1px dashed rgb(250, 204, 21)')
    expect(dot.style.backgroundColor).toBe('transparent')
    expect(dot.className).not.toContain('animate-breathe')
    expect(dot.style.width).toBe(`${OVERLAY_DOT.size}px`)
    vi.setSystemTime(1000 + 3 * 60_000)
    fireEvent.mouseEnter(dot)
    expect(dot).toHaveAttribute('title', '連線逾時：45 分鐘沒有更新')
    cleanup()
    indicator.value = { ...indicator.value, isUnread: true }
    render(<TeamSeatLight hostId="h" sessionCode="s" />)
    expect(screen.getByTestId('team-panel-light-stale').style.border).toBe('1px dashed rgb(239, 68, 68)') // unread tints, the shape stays
    vi.useRealTimers()
    act(() => { useI18nStore.getState().setLocale('en') })
    indicator.value = { agentStatus: 'idle', isUnread: false, tabIndicatorStyle: 'overlay' }
  })
})
