// spa/src/components/ApprovalPill.test.tsx — the corner pill a minimized approval dialog becomes (lead-team spec U22 (b)):
// `● 待核准 N · m:ss`, N across hosts and the nearest deadline's countdown, ticking each second; a click restores the
// dialog; a request it has not shown yet raises `data-flash` by one and runs one background flash, a close never does.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode, useLayoutEffect } from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ApprovalPill } from './ApprovalPill'
import { useApprovalStore } from '../stores/useApprovalStore'
import { useI18nStore } from '../stores/useI18nStore'
import { usePausedStore } from '../stores/usePausedStore'
import type { Approval } from '../lib/team/types'

const lead = (id: string, deadline: number, created = 1_000): Approval => ({
  id, kind: 'lead', host_id: 'd1',
  origin: { session_id: `S-${id}`, ref: '_40iueq', name: 'purdex-7c', pid: 1, proc_start: 'p', cwd: '/w', tmux: '' },
  payload: { reason: 'r', max_members: 3, roots: ['/w'] },
  state: 'open', created_at: created, deadline_at: deadline, lease_until: created + 30_000,
})
const adopt = (id: string, deadline: number, created = 1_000): Approval => ({
  ...lead(id, deadline, created),
  kind: 'adopt',
  payload: { team_id: 'team-1', target_ref: '_t00001', target_session_id: 'TS', target_address: 'mlab/t', target_cwd: '/w', target_tmux: 't:@1.%1' },
})

const pill = () => screen.getByTestId('approval-pill')
const opened = (hostId: string, a: Approval) => act(() => { useApprovalStore.getState().applyOpened(hostId, a) })
const closed = (hostId: string, a: Approval) => act(() => { useApprovalStore.getState().applyClosed(hostId, { ...a, state: 'denied' }) })

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 })
  useI18nStore.getState().setLocale('zh-TW')
  useApprovalStore.getState().reset()
  usePausedStore.getState().reset()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('ApprovalPill', () => {
  it('shows N across hosts and the nearest deadline as m:ss, and ticks each second', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 1_000 + 300_000))
    useApprovalStore.getState().applyOpened('h2', adopt('b', 1_000 + 65_000, 2_000))
    render(<ApprovalPill />)
    expect(pill().textContent).toBe('待核准 2 · 1:05')
    // The accessible name carries what the pill shows, then what a click does (P9b-2 review).
    expect(screen.getByRole('button', { name: '待核准 2 · 1:05，點一下還原核准對話框' })).toBe(pill())
    act(() => { vi.advanceTimersByTime(5_000) })
    expect(pill().textContent).toBe('待核准 2 · 1:00')
    expect(pill().getAttribute('aria-label')).toBe('待核准 2 · 1:00，點一下還原核准對話框')
    act(() => { vi.advanceTimersByTime(120_000) })
    expect(pill().textContent).toBe('待核准 2 · 0:00')
  })

  it('a click restores the dialog (minimized → false); a mousedown does not take the keyboard from where it is', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
    useApprovalStore.getState().setMinimized(true)
    render(<ApprovalPill />)
    expect(fireEvent.mouseDown(pill())).toBe(false) // default prevented: the focused terminal keeps focus
    fireEvent.click(pill())
    expect(useApprovalStore.getState().minimized).toBe(false)
  })

  it('what was open when it appeared is not new: data-flash starts at 0', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
    render(<ApprovalPill />)
    expect(pill().dataset.flash).toBe('0')
  })

  for (const [kind, make] of [['lead', lead], ['adopt', adopt]] as const) {
    it(`a new ${kind} request raises data-flash by one and N; the same request again does not`, () => {
      useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
      render(<ApprovalPill />)
      opened('h2', make('b', 400_000, 2_000))
      expect(pill().dataset.flash).toBe('1')
      expect(pill().textContent).toBe('待核准 2 · 6:39')
      opened('h2', make('b', 400_000, 2_000)) // a duplicate opened: the store ignores it
      expect(pill().dataset.flash).toBe('1')
    })
  }

  it('a request opened between the pill\'s render and its subscription is still new (a later sibling\'s layout effect)', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
    function OpensInLayoutEffect() {
      useLayoutEffect(() => { useApprovalStore.getState().applyOpened('h2', adopt('b', 400_000, 2_000)) }, [])
      return null
    }
    render(<><ApprovalPill /><OpensInLayoutEffect /></>)
    expect(pill().textContent).toBe('待核准 2 · 6:39')
    expect(pill().dataset.flash).toBe('1')
  })

  it('under StrictMode (double effects) a new request flashes once', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
    render(<StrictMode><ApprovalPill /></StrictMode>)
    expect(pill().dataset.flash).toBe('0')
    opened('h2', adopt('b', 400_000, 2_000))
    expect(pill().dataset.flash).toBe('1')
  })

  // A screen reader hears a new request once, politely, and never the per-second countdown (P9b-2 review).
  describe('the live region', () => {
    const live = () => screen.getByRole('status')

    it('is polite and silent until the count grows; then it says so once; a close and the countdown say nothing', () => {
      useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
      render(<ApprovalPill />)
      expect(live().getAttribute('aria-live')).toBe('polite')
      expect(live().textContent).toBe('')
      expect(live().dataset.announce).toBe('0')

      opened('h2', adopt('b', 400_000, 2_000))
      expect(live().textContent).toBe('新的核准申請，待核准 2 筆')
      expect(live().dataset.announce).toBe('1')
      const said = live().firstElementChild

      act(() => { vi.advanceTimersByTime(5_000) }) // the countdown moves
      closed('h2', adopt('b', 400_000, 2_000)) // and one closes
      expect(live().dataset.announce).toBe('1')
      expect(live().firstElementChild).toBe(said)
      expect(live().textContent).toBe('新的核准申請，待核准 2 筆')
    })

    it('a count it said before is said again: each announcement is a new node', () => {
      useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
      render(<ApprovalPill />)
      opened('h2', lead('b', 400_000, 2_000))
      const first = live().firstElementChild
      closed('h2', lead('b', 400_000, 2_000))
      opened('h2', lead('c', 400_000, 3_000))
      expect(live().dataset.announce).toBe('2')
      expect(live().textContent).toBe('新的核准申請，待核准 2 筆')
      expect(live().firstElementChild).not.toBe(first)
    })
  })

  it('a close updates N and the countdown without a flash', () => {
    useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
    useApprovalStore.getState().applyOpened('h2', lead('b', 120_000, 2_000))
    render(<ApprovalPill />)
    closed('h2', lead('b', 120_000, 2_000))
    expect(pill().textContent).toBe('待核准 1 · 9:59')
    expect(pill().dataset.flash).toBe('0')
  })

  it('runs one 600 ms background flash through element.animate when the platform has it', () => {
    const animate = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true })
    try {
      useApprovalStore.getState().applyOpened('h1', lead('a', 600_000))
      render(<ApprovalPill />)
      expect(animate).not.toHaveBeenCalled()
      opened('h1', adopt('b', 700_000, 2_000))
      expect(animate).toHaveBeenCalledTimes(1)
      expect(animate.mock.instances[0]).toBe(pill())
      expect(animate.mock.calls[0][1]).toMatchObject({ duration: 600 })
      closed('h1', adopt('b', 700_000, 2_000))
      expect(animate).toHaveBeenCalledTimes(1)
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate
    }
  })
})

describe('ApprovalPill: cards that went unanswered', () => {
  const SENTINEL = Date.UTC(9999, 11, 31)
  // Only relay cards go unanswered (relay.unanswered.v1); this block goes with that feature in 8a.
  const relay = (id: string, deadline: number, created = 1_000): Approval => ({
    ...lead(id, deadline, created),
    kind: 'self_relay',
    payload: { op_id: 'op-1', used_percentage: 72, window: 1_000_000 },
  })
  const unanswered = (id: string, created = 1_000): Approval => ({ ...relay(id, SENTINEL, created), unanswered_at: created + 500 })

  // Mutation gate: let the sentinel deadline count as the nearest -> the countdown is ~2.9e11 s -> red.
  it('the nearest deadline skips an unanswered card', () => {
    useApprovalStore.getState().applyOpened('h1', unanswered('a'))
    useApprovalStore.getState().applyOpened('h1', lead('b', 1_000 + 65_000, 2_000))
    render(<ApprovalPill />)
    expect(pill().textContent).toBe('待核准 2 · 1:05')
  })

  it('only unanswered cards open: the pill stays, with no countdown', () => {
    useApprovalStore.getState().applyOpened('h1', unanswered('a'))
    render(<ApprovalPill />)
    expect(pill().textContent).toBe('待核准 1 · 已暫停作業')
  })

  it('nothing open: no pill', () => {
    const { container } = render(<ApprovalPill />)
    expect(container.querySelector('[data-testid="approval-pill"]')).toBeNull()
  })

  // Mutation gate: drop rule (b) from nearestDeadline -> the card past its deadline is still "nearest" -> red.
  it('a card held since opened that ran out, with its session paused for relay_unanswered: no countdown', () => {
    useApprovalStore.getState().applyOpened('h1', relay('a', 1_000 + 5_000))
    render(<ApprovalPill />)
    expect(pill().textContent).toBe('待核准 1 · 0:05')
    act(() => { vi.advanceTimersByTime(6_000) })
    expect(pill().textContent).toBe('待核准 1 · 0:00')
    act(() => { usePausedStore.getState().set('h1', [{ session_id: 'S-a', ref: '_x', title: '', role: 'solo', causes: ['relay_unanswered'], since: 1, lead_ref: '', bounced: 0 }], 1) })
    expect(pill().textContent).toBe('待核准 1 · 已暫停作業')
  })
})
