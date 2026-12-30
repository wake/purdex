// spa/src/components/TabStatusIndicator.test.tsx
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, cleanup, act } from '@testing-library/react'
import { HandPalm } from '@phosphor-icons/react'
import { TabStatusIndicator } from './TabStatusIndicator'
import { useI18nStore } from '../stores/useI18nStore'

/** The path data of a fill-weight HandPalm — identifies the glyph regardless of size/colour. */
function handPalmPath(): string | null {
  const { container, unmount } = render(<HandPalm weight="fill" />)
  const d = container.querySelector('path')?.getAttribute('d') ?? null
  unmount()
  return d
}

// Permission channel PC2 / spec §5.4, user decision 2026-10-08: on a tab, 「等待核准」 is a warning-coloured
// HandPalm at the light, with the existing `executions.activity.awaiting_approval` text as its tooltip and
// accessible name — not label text. Coordinator ruling (PR #1792 review): the light itself does not move or
// resize when a request arrives or is answered — overlay keeps the waiting dot exactly and adds the hand to its
// left; replace draws the hand inside the dot's own 8×8 slot.
describe('TabStatusIndicator — awaiting approval', () => {
  afterEach(() => { act(() => { useI18nStore.getState().setLocale('en') }) })

  it('overlay: the waiting dot stays, the HandPalm sits beside it, tooltip + aria-label on the wrapper (en)', () => {
    cleanup()
    act(() => { useI18nStore.getState().setLocale('en') })
    const expected = handPalmPath()
    render(<TabStatusIndicator status="waiting" mode="overlay" isActive={false} awaitingApproval />)
    const wrapper = screen.getByTestId('tab-status-awaiting')
    expect(wrapper).toHaveAttribute('role', 'img')
    expect(wrapper).toHaveAttribute('title', 'Waiting for the user: Awaiting approval')
    expect(wrapper).toHaveAttribute('aria-label', 'Waiting for the user: Awaiting approval')
    // One name only: the dot inside says nothing of its own.
    expect(wrapper.querySelector('[title], [aria-label]')).toBeNull()
    // The wrapper generates no box: both children keep positioning against the icon slot like the bare dot.
    expect(wrapper.style.display).toBe('contents')
    const dot = screen.getByTestId('tab-status-indicator')
    const hand = screen.getByTestId('tab-status-awaiting-hand')
    expect(wrapper.contains(dot)).toBe(true)
    expect(wrapper.contains(hand)).toBe(true)
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')
    expect(hand.getAttribute('fill')).toBe('#facc15')
    expect(hand.querySelector('path')!.getAttribute('d')).toBe(expected)
  })

  it('overlay, zh-TW: tooltip + aria-label read 等待核准', () => {
    cleanup()
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    render(<TabStatusIndicator status="waiting" mode="overlay" isActive awaitingApproval />)
    const wrapper = screen.getByTestId('tab-status-awaiting')
    expect(wrapper).toHaveAttribute('title', '等使用者回答：等待核准')
    expect(wrapper).toHaveAttribute('aria-label', '等使用者回答：等待核准')
  })

  it.each([false, true])('overlay (isActive=%s): a request arriving / being answered never moves, resizes or recolours the dot', (isActive) => {
    cleanup()
    const ring = isActive ? 'var(--surface-active)' : 'var(--surface-secondary)'
    const { rerender } = render(<TabStatusIndicator status="waiting" mode="overlay" isActive={isActive} />)
    const plain = screen.getByTestId('tab-status-indicator')
    const plainStyle = plain.getAttribute('style')
    const plainClass = plain.className
    expect(screen.queryByTestId('tab-status-awaiting-hand')).toBeNull()

    rerender(<TabStatusIndicator status="waiting" mode="overlay" isActive={isActive} awaitingApproval />)
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.getAttribute('style')).toBe(plainStyle)
    expect(dot.className).toBe(plainClass)
    expect(dot.style.width).toBe('6px')
    expect(dot.style.height).toBe('6px')
    expect(dot.style.position).toBe('absolute')
    expect(dot.style.top).toBe('-1px')
    expect(dot.style.right).toBe('-2px')
    expect(dot.style.boxShadow).toBe(`0 0 0 1.5px ${ring}`)
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')

    // The hand: 8px, immediately left of the dot (dot right + dot width + 1px), same top, same ring colour.
    const hand = screen.getByTestId('tab-status-awaiting-hand')
    expect(hand.getAttribute('width')).toBe('8')
    expect(hand.getAttribute('height')).toBe('8')
    expect(hand.style.position).toBe('absolute')
    expect(hand.style.top).toBe('-1px')
    expect(hand.style.right).toBe('5px')
    expect(hand.style.filter).toBe(`drop-shadow(0 0 1px ${ring})`)

    rerender(<TabStatusIndicator status="waiting" mode="overlay" isActive={isActive} />)
    expect(screen.getByTestId('tab-status-indicator').getAttribute('style')).toBe(plainStyle)
    expect(screen.queryByTestId('tab-status-awaiting-hand')).toBeNull()
    expect(screen.queryByTestId('tab-status-awaiting')).toBeNull()
  })

  it('overlay + unread: a waiting dot stays yellow (unread never overrides ask); the hand keeps the warning colour', () => {
    cleanup()
    const { rerender } = render(<TabStatusIndicator status="waiting" mode="overlay" isActive={false} isUnread />)
    const plainStyle = screen.getByTestId('tab-status-indicator').getAttribute('style')
    rerender(<TabStatusIndicator status="waiting" mode="overlay" isActive={false} isUnread awaitingApproval />)
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.getAttribute('style')).toBe(plainStyle)
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')
    expect(screen.getByTestId('tab-status-awaiting-hand').getAttribute('fill')).toBe('#facc15')
  })

  it('replace: the HandPalm inside the dot\'s own 8×8 slot, tooltip + aria-label (en, then zh-TW)', () => {
    cleanup()
    act(() => { useI18nStore.getState().setLocale('en') })
    const expected = handPalmPath()
    const { unmount } = render(<TabStatusIndicator status="waiting" mode="replace" isActive={false} awaitingApproval />)
    expect(screen.queryByTestId('tab-status-indicator')).toBeNull()
    const slot = screen.getByTestId('tab-status-awaiting')
    expect(slot).toHaveAttribute('role', 'img')
    expect(slot).toHaveAttribute('title', 'Waiting for the user: Awaiting approval')
    expect(slot).toHaveAttribute('aria-label', 'Waiting for the user: Awaiting approval')
    expect(slot.style.position).not.toBe('absolute')
    const hand = screen.getByTestId('tab-status-awaiting-hand')
    expect(slot.contains(hand)).toBe(true)
    expect(hand.getAttribute('fill')).toBe('#facc15')
    expect(hand.querySelector('path')!.getAttribute('d')).toBe(expected)
    unmount()
    act(() => { useI18nStore.getState().setLocale('zh-TW') })
    render(<TabStatusIndicator status="waiting" mode="replace" isActive={false} awaitingApproval />)
    expect(screen.getByTestId('tab-status-awaiting')).toHaveAttribute('title', '等使用者回答：等待核准')
    expect(screen.getByTestId('tab-status-awaiting')).toHaveAttribute('aria-label', '等使用者回答：等待核准')
  })

  it.each([false, true])('replace (isActive=%s): a request arriving / being answered keeps the 8×8 slot', (isActive) => {
    cleanup()
    const { rerender } = render(<TabStatusIndicator status="waiting" mode="replace" isActive={isActive} />)
    const plain = screen.getByTestId('tab-status-indicator')
    const { width, height } = plain.style
    expect([width, height]).toEqual(['8px', '8px'])
    expect(plain.className).toContain('flex-shrink-0')
    expect(screen.queryByTestId('tab-status-awaiting-hand')).toBeNull()

    rerender(<TabStatusIndicator status="waiting" mode="replace" isActive={isActive} awaitingApproval />)
    const slot = screen.getByTestId('tab-status-awaiting')
    expect(slot.style.width).toBe(width)
    expect(slot.style.height).toBe(height)
    expect(slot.className).toContain('flex-shrink-0')
    const hand = screen.getByTestId('tab-status-awaiting-hand')
    expect(hand.getAttribute('width')).toBe('8')
    expect(hand.getAttribute('height')).toBe('8')

    rerender(<TabStatusIndicator status="waiting" mode="replace" isActive={isActive} />)
    expect(screen.getByTestId('tab-status-indicator').style.width).toBe(width)
    expect(screen.queryByTestId('tab-status-awaiting-hand')).toBeNull()
  })

  it.each(['overlay', 'replace'] as const)('%s: a plain `waiting` (a terminal agent) keeps the yellow dot, no hand', (mode) => {
    cleanup()
    render(<TabStatusIndicator status="waiting" mode={mode} isActive={false} />)
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')
    expect(dot).toHaveAttribute('title', 'Waiting for the user')
    expect(dot).toHaveAttribute('aria-label', 'Waiting for the user')
    expect(screen.queryByTestId('tab-status-awaiting')).toBeNull()
  })

  it('awaitingApproval={false} is the default rendering', () => {
    cleanup()
    render(<TabStatusIndicator status="waiting" mode="overlay" isActive={false} awaitingApproval={false} />)
    expect(screen.getByTestId('tab-status-indicator')).toBeTruthy()
    expect(screen.queryByTestId('tab-status-awaiting')).toBeNull()
  })

  // The summary can carry the pending request before useWorkerAgentProjection has written a status (first paint
  // after a cold load), or while the projection still says something else: awaiting is a waiting light regardless.
  it.each(['overlay', 'replace'] as const)('%s: awaiting with no status yet still shows the awaiting light', (mode) => {
    cleanup()
    render(<TabStatusIndicator status={undefined} mode={mode} isActive={false} awaitingApproval />)
    expect(screen.getByTestId('tab-status-awaiting')).toHaveAttribute('title', 'Waiting for the user: Awaiting approval')
    expect(screen.getByTestId('tab-status-awaiting-hand')).toBeTruthy()
  })

  it.each(['running', 'idle', 'error'] as const)('overlay: awaiting while the projection still says %s → drawn as waiting', (status) => {
    cleanup()
    render(<TabStatusIndicator status={status} mode="overlay" isActive={false} awaitingApproval />)
    expect(screen.queryByTestId('tab-status-error')).toBeNull()
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')
    expect(dot.className).not.toContain('animate-breathe')
    expect(screen.getByTestId('tab-status-awaiting-hand')).toBeTruthy()
  })
})

describe('TabStatusIndicator', () => {
  it('renders nothing when status is undefined', () => {
    cleanup()
    const { container } = render(
      <TabStatusIndicator status={undefined} mode="overlay" isActive={false} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders dot for overlay mode with running status', () => {
    cleanup()
    render(
      <TabStatusIndicator status="running" mode="overlay" isActive={false} />,
    )
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot).toBeTruthy()
    expect(dot.style.width).toBe('6px')
    expect(dot.style.height).toBe('6px')
    expect(dot.style.position).toBe('absolute')
    expect(dot.style.top).toBe('-1px')
    expect(dot.style.right).toBe('-2px')
    expect(dot.style.backgroundColor).toBe('rgb(74, 222, 128)')
  })

  it('renders dot for replace mode', () => {
    cleanup()
    render(
      <TabStatusIndicator status="waiting" mode="replace" isActive={true} />,
    )
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot).toBeTruthy()
    expect(dot.style.width).toBe('8px')
    expect(dot.style.height).toBe('8px')
    expect(dot.style.backgroundColor).toBe('rgb(250, 204, 21)')
  })

  it('overlay mode: tints dot red when isUnread (not error)', () => {
    cleanup()
    render(
      <TabStatusIndicator status="idle" mode="overlay" isActive={false} isUnread />,
    )
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.style.backgroundColor).toBe('rgb(239, 68, 68)')
  })

  it('overlay mode: waiting + unread stays yellow', () => {
    cleanup()
    render(<TabStatusIndicator status="waiting" mode="overlay" isActive={false} isUnread />)
    expect(screen.getByTestId('tab-status-indicator').style.backgroundColor).toBe('rgb(250, 204, 21)')
  })

  it('overlay mode: running + unread is red', () => {
    cleanup()
    render(<TabStatusIndicator status="running" mode="overlay" isActive={false} isUnread />)
    expect(screen.getByTestId('tab-status-indicator').style.backgroundColor).toBe('rgb(239, 68, 68)')
  })

  it('replace mode: waiting + unread keeps the yellow dot', () => {
    cleanup()
    render(<TabStatusIndicator status="waiting" mode="replace" isActive={false} isUnread />)
    expect(screen.getByTestId('tab-status-indicator').style.backgroundColor).toBe('rgb(250, 204, 21)')
  })

  it('overlay mode: running animates breathe when not unread', () => {
    cleanup()
    render(
      <TabStatusIndicator status="running" mode="overlay" isActive={false} />,
    )
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.className).toContain('animate-breathe')
  })

  it('overlay mode: unread dot stays static (no animate-breathe)', () => {
    // Component-level invariant: unread tint is informational, not a call-to-
    // action — it must not pulse. The store layer also clears unread on
    // running, but the indicator must not breathe even if both flags arrive.
    cleanup()
    render(
      <TabStatusIndicator status="running" mode="overlay" isActive={false} isUnread />,
    )
    const dot = screen.getByTestId('tab-status-indicator')
    expect(dot.className).not.toContain('animate-breathe')
  })

  it('overlay mode: renders warning-diamond instead of dot when status is error', () => {
    cleanup()
    render(
      <TabStatusIndicator status="error" mode="overlay" isActive={false} />,
    )
    expect(screen.queryByTestId('tab-status-indicator')).toBeNull()
    expect(screen.getByTestId('tab-status-error')).toBeTruthy()
  })

  it('replace mode: renders warning-diamond instead of dot when status is error', () => {
    cleanup()
    render(
      <TabStatusIndicator status="error" mode="replace" isActive={false} />,
    )
    expect(screen.queryByTestId('tab-status-indicator')).toBeNull()
    expect(screen.getByTestId('tab-status-error')).toBeTruthy()
  })
})

describe('TabStatusIndicator — light note', () => {
  const interrupted = { kind: 'interrupted' } as const
  const failed = { kind: 'failed', reason: 'rate_limit', message: '' } as const
  beforeEach(() => { act(() => { useI18nStore.getState().setLocale('zh-TW') }) })
  afterEach(() => { cleanup(); act(() => { useI18nStore.getState().setLocale('en') }) })

  it.each(['overlay', 'replace'] as const)('%s: interrupted is a square in the idle dot\'s geometry and colour', (mode) => {
    const { unmount } = render(<TabStatusIndicator status="idle" mode={mode} isActive={false} />)
    const dot = screen.getByTestId('tab-status-indicator')
    const dotStyle = dot.getAttribute('style')!
    expect(dot).not.toHaveAttribute('title')
    expect(dot).not.toHaveAttribute('role')
    expect(dot).not.toHaveAttribute('aria-label')
    unmount()
    render(<TabStatusIndicator status="idle" mode={mode} isActive={false} note={interrupted} />)
    const square = screen.getByTestId('tab-status-interrupted')
    expect(square.className).not.toContain('rounded-full')
    expect(square.style.borderRadius).toBe('1px')
    expect(square.getAttribute('style')!.replace(' border-radius: 1px;', '')).toBe(dotStyle)
    expect(square).toHaveAttribute('role', 'img')
    expect(square).toHaveAttribute('title', '使用者終止')
    expect(square).toHaveAttribute('aria-label', '使用者終止')
    expect(screen.queryByTestId('tab-status-indicator')).toBeNull()
  })

  it('an earlier unread still tints the square red', () => {
    render(<TabStatusIndicator status="idle" mode="overlay" isActive={false} isUnread note={interrupted} />)
    const square = screen.getByTestId('tab-status-interrupted')
    expect(square.style.backgroundColor).toBe('rgb(239, 68, 68)')
    expect(square.style.borderRadius).toBe('1px')
  })

  it('awaiting approval wins over the note, and a note that does not match the status is ignored', () => {
    const { unmount } = render(<TabStatusIndicator status="idle" mode="overlay" isActive={false} awaitingApproval note={interrupted} />)
    expect(screen.queryByTestId('tab-status-interrupted')).toBeNull()
    expect(screen.getByTestId('tab-status-awaiting')).toBeTruthy()
    unmount()
    render(<TabStatusIndicator status="running" mode="overlay" isActive={false} note={interrupted} />)
    expect(screen.queryByTestId('tab-status-interrupted')).toBeNull()
  })

  it.each(['overlay', 'replace'] as const)('%s: a failed light says why on the diamond', (mode) => {
    render(<TabStatusIndicator status="error" mode={mode} isActive={false} note={failed} />)
    const wrapper = screen.getByRole('img', { name: '錯誤停止：額度用完' })
    expect(wrapper).toHaveAttribute('title', '錯誤停止：額度用完')
    expect(wrapper.style.display).toBe('contents')
    expect(wrapper).toContainElement(screen.getByTestId('tab-status-error'))
  })

  it('a failure with nothing to say is the name alone', () => {
    render(<TabStatusIndicator status="error" mode="overlay" isActive={false} note={{ kind: 'failed', reason: 'x', message: '' }} />)
    expect(screen.getByRole('img', { name: '錯誤停止' })).toHaveAttribute('title', '錯誤停止')
  })

  it.each(['overlay', 'replace'] as const)('%s: every state names its light', (mode) => {
    const cases = [
      ['running', false, '執行中'], ['waiting', false, '等使用者回答'], ['idle', true, '執行完成'], ['error', false, '錯誤停止'],
    ] as const
    for (const [status, isUnread, name] of cases) {
      const { unmount } = render(<TabStatusIndicator status={status} mode={mode} isActive={false} isUnread={isUnread} />)
      const light = screen.getByRole('img', { name })
      expect(light).toHaveAttribute('title', name)
      expect(light).toHaveAttribute('aria-label', name)
      unmount()
    }
  })
})

describe('TabStatusIndicator — stale', () => {
  beforeEach(() => { act(() => { useI18nStore.getState().setLocale('zh-TW') }); vi.useFakeTimers({ now: 1000 }) })
  afterEach(() => { cleanup(); vi.useRealTimers(); act(() => { useI18nStore.getState().setLocale('en') }) })
  const note = { kind: 'stale', staleMs: 42 * 60_000, receivedAt: 1000 } as const

  it.each(['overlay', 'replace'] as const)('%s: a hollow dashed amber circle, the dot\'s size, not breathing', (mode) => {
    const { unmount } = render(<TabStatusIndicator status="running" mode={mode} isActive={false} />)
    const size = screen.getByTestId('tab-status-indicator').style.width
    unmount()
    render(<TabStatusIndicator status="running" mode={mode} isActive={false} note={note} />)
    const dot = screen.getByTestId('tab-status-stale')
    expect(dot.style.border).toBe('1px dashed rgb(250, 204, 21)')
    expect(dot.style.backgroundColor).toBe('transparent')
    expect(dot.className).toContain('rounded-full')
    expect(dot.className).not.toContain('animate-breathe')
    expect([dot.style.width, dot.style.height]).toEqual([size, size])
    expect(dot).toHaveAttribute('title', '連線逾時：42 分鐘沒有更新')
    vi.setSystemTime(1000 + 3 * 60_000)
    fireEvent.mouseEnter(dot)
    expect(dot).toHaveAttribute('title', '連線逾時：45 分鐘沒有更新')
    expect(dot).toHaveAttribute('aria-label', '連線逾時：45 分鐘沒有更新')
  })

  it('unread tints the outline red and keeps the shape', () => {
    render(<TabStatusIndicator status="running" mode="overlay" isActive={false} isUnread note={note} />)
    const { border, backgroundColor } = screen.getByTestId('tab-status-stale').style
    expect([border, backgroundColor]).toEqual(['1px dashed rgb(239, 68, 68)', 'transparent'])
  })

  it('another agent\'s stale light does not keep the minutes the pointer left on this one', () => {
    const { rerender } = render(<TabStatusIndicator status="running" mode="overlay" isActive={false} note={note} />)
    vi.setSystemTime(1000 + 3 * 60_000)
    fireEvent.mouseEnter(screen.getByTestId('tab-status-stale'))
    rerender(<TabStatusIndicator status="running" mode="overlay" isActive={false} note={{ ...note, receivedAt: Date.now() }} />)
    expect(screen.getByTestId('tab-status-stale')).toHaveAttribute('title', '連線逾時：42 分鐘沒有更新')
  })

  it('is ignored when the status is not running', () => {
    render(<TabStatusIndicator status="idle" mode="overlay" isActive={false} note={note} />)
    expect(screen.queryByTestId('tab-status-stale')).toBeNull()
  })
})
