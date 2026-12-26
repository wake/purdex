import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { Clock } from '@phosphor-icons/react'
import { CcUsageSegments, HostQuotaSegments } from './UsageSegments'
import { UsageSegment } from './UsageSegment'
import { clearHostQuotaState } from '../../hooks/useHostQuota'
import { useHostStore } from '../../stores/useHostStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import * as hostApi from '../../lib/host-api'
import { useAgentStore } from '../../stores/useAgentStore'
import { compositeKey } from '../../lib/composite-key'

vi.mock('../../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../../lib/host-api')>()), hostFetch: vi.fn() }))
const hostFetch = vi.mocked(hostApi.hostFetch)
vi.mock('@lobehub/icons-static-svg/icons/gemini.svg?react', () => ({ default: () => <svg data-testid="gemini-logo" /> }))
vi.mock('@lobehub/icons-static-svg/icons/grok.svg?react', () => ({ default: () => <svg data-testid="grok-logo" /> }))

const NOW = 1_800_000_000_000
const payload = (over: Record<string, unknown> = {}) => ({
  context_window: { used_percentage: 23 },
  rate_limits: {
    five_hour: { used_percentage: 24, resets_at: (NOW + (2 * 60 + 13) * 60_000) / 1000 },
    seven_day: { used_percentage: 93, resets_at: (NOW + 3 * 86_400_000) / 1000 },
  },
  ...over,
})
const seed = (raw: Record<string, unknown>, receivedAt = NOW) =>
  useAgentStore.setState({ ccStatus: { [compositeKey('h1', 's1')]: { receivedAt, raw } } })

const win = (kind: string, used: number, resetsAt: number) => ({ kind, minutes: kind === '5h' ? 300 : 10080, percent_used: used, resets_at: resetsAt, at: NOW })
const claude = (over: Record<string, unknown> = {}) => ({ provider: 'claude', account_id: 'a', state: 'ok', at: NOW, windows: [win('5h', 24, NOW + 133 * 60_000), win('7d', 93, NOW + 133 * 60_000 + 60_000 * 0)], ...over })
const codex = (over: Record<string, unknown> = {}) => ({ provider: 'codex', account_id: 'b', state: 'ok', at: NOW, windows: [win('5h', 10, NOW + 60 * 60_000)], ...over })
/** The host announces quota.v1 and answers `GET /api/quota` with these readings (`pending`: never answers). */
async function daemon(readings: unknown[], pending?: Promise<never>) {
  useNexHostStore.setState({ byHost: { h1: { daemonCapabilities: ['quota.v1'] } } } as never)
  hostFetch.mockImplementation(async () => (pending ?? new Response(JSON.stringify({ readings }))) as never)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  useAgentStore.setState({ ccStatus: {} })
  clearHostQuotaState()
  hostFetch.mockReset()
  useHostStore.setState({ hosts: { h1: { id: 'h1', name: 'h', ip: '1.2.3.4', port: 7860, order: 0 } }, hostOrder: ['h1'], runtime: { h1: { status: 'connected' } } } as never)
  useNexHostStore.setState({ byHost: {} } as never)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('CcUsageSegments', () => {
  it('renders nothing without a snapshot or without usable fields', () => {
    const { container, rerender } = render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(container.innerHTML).toBe('')
    seed({ model: { id: 'x' } })
    rerender(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(container.innerHTML).toBe('')
  })

  it('shows icon + ring + number (ring: context = used, limits = remaining; number: all remaining), with no text label, and names the limit in tooltip and aria-label', () => {
    seed(payload())
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    const ctx = screen.getByTestId('status-seg-usage-context')
    expect(ctx.textContent).toBe('77%')
    expect(ctx.title).toBe('Context window: 77% left (23% used)')
    expect(ctx.getAttribute('aria-label')).toBe(ctx.title)
    const five = screen.getByTestId('status-seg-usage-five-hour')
    expect(five.textContent).toBe('76%')
    expect(five.title).toContain('5-hour limit: 76% left (24% used)')
    expect(five.title).toContain('resets in 2h13m')
    const week = screen.getByTestId('status-seg-usage-seven-day')
    expect(week.textContent).toBe('7%')
    expect(week.title).toContain('Weekly limit: 7% left (93% used)')
    expect(week.title).toContain('resets in 3d0h')
    for (const el of [ctx, five, week]) {
      expect(el.textContent).not.toMatch(/ctx|5h|7d/)
      expect(el.querySelector('svg')).toBeTruthy()
    }
  })

  it('context number shows what is LEFT: used 37 -> 63%, used 15 -> 85%, used 120 -> 0%, used -5 -> 100%', () => {
    for (const [used, shown] of [[37, '63%'], [15, '85%'], [120, '0%'], [-5, '100%']] as const) {
      cleanup()
      seed(payload({ context_window: { used_percentage: used } }))
      render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
      expect(screen.getByTestId('status-seg-usage-context').textContent).toBe(shown)
    }
  })

  it('limits show what is LEFT: used 12 -> 88%, used 61 -> 39%, used 120 -> 0%, used -5 -> 100%', () => {
    for (const [used, shown] of [[12, '88%'], [61, '39%'], [120, '0%'], [-5, '100%']] as const) {
      cleanup()
      seed(payload({ rate_limits: { five_hour: { used_percentage: used }, seven_day: { used_percentage: used } } }))
      render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
      expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe(shown)
      expect(screen.getByTestId('status-seg-usage-seven-day').textContent).toBe(shown)
    }
  })

  it('context ring lit = USED (37 -> 37% arc); limit rings lit = REMAINING; tone follows used', () => {
    seed(payload({ context_window: { used_percentage: 37 }, rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 93 } } }))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    const arcOf = (id: string) => screen.getByTestId(id).querySelector('[data-testid="usage-ring-arc"]')!
    const frac = (a: Element) => { const [on, total] = a.getAttribute('stroke-dasharray')!.split(' ').map(Number); return on / total }
    const ctx = arcOf('status-seg-usage-context')
    expect(ctx.getAttribute('data-shown')).toBe('37')
    expect(frac(ctx)).toBeCloseTo(0.37, 5)
    expect(ctx.getAttribute('data-tone')).toBe('ok')
    expect(ctx.getAttribute('data-direction')).toBe('ccw') // a used ring grows counterclockwise
    const five = arcOf('status-seg-usage-five-hour')
    expect(five.getAttribute('data-used')).toBe('12')
    expect(five.getAttribute('data-shown')).toBe('88')
    expect(frac(five)).toBeCloseTo(0.88, 5)
    const week = arcOf('status-seg-usage-seven-day')
    expect(week.getAttribute('data-shown')).toBe('7')
    expect(frac(week)).toBeCloseTo(0.07, 5)
    expect(week.getAttribute('data-tone')).toBe('danger')
    expect(week.getAttribute('data-direction')).toBe('cw') // remaining: bright part runs clockwise from 12, so it shrinks counterclockwise
    expect(week.getAttribute('class')).toContain('stroke-status-error')
  })

  it('limit ring clamps: used 120 -> 0% lit, used -5 -> 100% lit', () => {
    seed(payload({ rate_limits: { five_hour: { used_percentage: 120 }, seven_day: { used_percentage: -5 } } }))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    const shown = (id: string) => screen.getByTestId(id).querySelector('[data-testid="usage-ring-arc"]')!.getAttribute('data-shown')
    expect(shown('status-seg-usage-five-hour')).toBe('0')
    expect(shown('status-seg-usage-seven-day')).toBe('100')
  })

  it.each([[69, 'ok', 'stroke-status-success'], [70, 'warn', 'stroke-status-warning'], [89, 'warn', 'stroke-status-warning'], [90, 'danger', 'stroke-status-error']])(
    'ring tone at used %i is %s', (used, tone, cls) => {
      seed(payload({ context_window: { used_percentage: used } }))
      render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
      const arc = screen.getByTestId('status-seg-usage-context').querySelector('[data-testid="usage-ring-arc"]')!
      expect(arc.getAttribute('data-tone')).toBe(tone)
      expect(arc.getAttribute('class')).toContain(cls)
    })

  it('omits the limit segments when rate_limits is absent', () => {
    seed({ context_window: { used_percentage: 10 } })
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-context')).toBeTruthy()
    expect(screen.queryByTestId('status-seg-usage-five-hour')).toBeNull()
    expect(screen.queryByTestId('status-seg-usage-seven-day')).toBeNull()
  })

  it('never dims, however old the snapshot (user 2026-10-12), and prints no stale wording', () => {
    seed(payload(), NOW - 20 * 60_000)
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    for (const id of ['status-seg-usage-context', 'status-seg-usage-five-hour', 'status-seg-usage-seven-day']) {
      const el = screen.getByTestId(id)
      expect(el.dataset.dim).toBeUndefined()
      expect(el.className).not.toContain('opacity-50')
      expect(el.getAttribute('aria-label')).not.toContain('10')
    }
    act(() => { vi.advanceTimersByTime(60 * 60_000) })
    expect(screen.getByTestId('status-seg-usage-context').dataset.dim).toBeUndefined()
  })

  it('5h / 7d follow the host\'s freshest snapshot while context stays the session\'s own', () => {
    useAgentStore.setState({ ccStatus: {
      [compositeKey('h1', 's1')]: { receivedAt: NOW - 3_600_000, raw: payload({ context_window: { used_percentage: 10 } }) },
      [compositeKey('h1', 's2')]: { receivedAt: NOW, raw: payload({
        context_window: { used_percentage: 80 },
        rate_limits: { five_hour: { used_percentage: 70, resets_at: (NOW + 60_000) / 1000 } },
      }) },
    } })
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-context').textContent).toContain('90%')
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toContain('30%')
    expect(screen.getByTestId('status-seg-usage-seven-day').textContent).toContain('7%')
  })

  it('drops its low-priority segments with the container-query classes the bar uses', () => {
    seed(payload())
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-context').className).toContain('max-[600px]:hidden')
    expect(screen.getByTestId('status-seg-usage-five-hour').className).toContain('max-[700px]:hidden')
  })

  it('a session with no snapshot of its own shows no context, only the host limits', () => {
    seed(payload())
    render(<CcUsageSegments hostId="h1" sessionCode="other" />)
    expect(screen.queryByTestId('status-seg-usage-context')).toBeNull()
    expect(screen.getByTestId('status-seg-usage-five-hour')).toBeTruthy()
  })
})

describe('one normalised used value', () => {
  it.each([
    [69.4, 69, 'ok', 31], [69.6, 70, 'warn', 30], [89.6, 90, 'danger', 10], [99.6, 100, 'danger', 0], [120, 100, 'danger', 0], [-5, 0, 'ok', 100],
  ])('used %f -> used %i, %s; context ring shows used, number shows left, tooltip names both (left %i)', (raw, used, tone, left) => {
    seed(payload({ context_window: { used_percentage: raw } }))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    const seg = screen.getByTestId('status-seg-usage-context')
    const arc = seg.querySelector('[data-testid="usage-ring-arc"]')!
    expect(arc.getAttribute('data-used')).toBe(String(used))
    expect(arc.getAttribute('data-tone')).toBe(tone)
    expect(seg.textContent).toBe(`${left}%`)
    expect(arc.getAttribute('data-shown')).toBe(String(used))
    expect(seg.title).toBe(`Context window: ${left}% left (${used}% used)`)
  })

  it('the limit tooltips use the same normalised value', () => {
    seed(payload({ rate_limits: { five_hour: { used_percentage: 120 }, seven_day: { used_percentage: -5 } } }))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-five-hour').title).toBe('5-hour limit: 0% left (100% used)')
    expect(screen.getByTestId('status-seg-usage-seven-day').title).toBe('Weekly limit: 100% left (0% used)')
  })
})

describe('accessible names and hiding', () => {
  it('each usage is an img named with the limit, what is left and what is used', () => {
    seed(payload())
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByRole('img', { name: /Context window: 77% left \(23% used\)/ })).toBeTruthy()
    expect(screen.getByRole('img', { name: /5-hour limit: 76% left \(24% used\)/ })).toBeTruthy()
    expect(screen.getByRole('img', { name: /Weekly limit: 7% left \(93% used\)/ })).toBeTruthy()
  })

  it('the wrapper hides at the breakpoint where all its children are hidden', async () => {
    seed(payload())
    const { unmount } = render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-usage').className).toContain('max-[600px]:hidden')
    unmount()
    seed({ rate_limits: { five_hour: { used_percentage: 5 } } })
    const r2 = render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-usage').className).toContain('max-[700px]:hidden')
    r2.unmount()
    await daemon([claude()])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(screen.getByTestId('status-usage').className).toContain('max-[700px]:hidden')
  })
})

describe('the host daemon\'s quota', () => {
  const tag = (p: string) => screen.getByTestId(`status-quota-${p}`)
  // the brand logo's own <title> is not text the reader sees
  const text = (el: HTMLElement) => { const c = el.cloneNode(true) as HTMLElement; c.querySelectorAll('svg').forEach((n) => n.remove()); return c.textContent }
  const arcTone = (el: HTMLElement) => el.querySelector('[data-testid="usage-ring-arc"]')!.getAttribute('data-tone')

  it('Claude alone: the 5h / 7d rings (same test ids), from the daemon; a window it lacks is not drawn, never 0', async () => {
    await daemon([claude({ windows: [win('5h', 41, NOW + 90 * 60_000)] })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(hostFetch).toHaveBeenCalledWith('h1', '/api/quota', expect.anything())
    const five = screen.getByTestId('status-seg-usage-five-hour')
    expect(five.textContent).toBe('59%')
    expect(five.title).toContain('resets in 1h30m')
    expect(screen.queryByTestId('status-seg-usage-seven-day')).toBeNull()
  })

  it('two providers: one tag each, in order, with the remaining share and the countdown; only the colour warns', async () => {
    await daemon([codex(), claude()])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(screen.getAllByTestId(/^status-quota-(claude|codex)$/).map((e) => e.dataset.testid)).toEqual(['status-quota-claude', 'status-quota-codex'])
    expect(text(tag('claude'))).toBe('7%2h13m') // the tightest is the weekly window
    expect(text(tag('codex'))).toBe('90%1h00m')
    expect(tag('claude').querySelector('svg')).toBeTruthy()
    expect(tag('claude').className).not.toMatch(/opacity|dim/)
    expect(screen.queryByTestId('status-seg-usage-five-hour')).toBeNull()
  })

  it('the Claude tag is the account of this terminal session; without one, the host\'s selected account', async () => {
    const readings = [claude({ account_id: 'a1', windows: [win('5h', 10, NOW + 60_000)] }), claude({ account_id: 'a2', selected: true, windows: [win('5h', 40, NOW + 60_000)] }),
      claude({ account_id: 'a3', windows: [win('5h', 70, NOW + 60_000)] }), codex()]
    useNexHostStore.setState({ byHost: { h1: { daemonCapabilities: ['quota.v1'] } } } as never)
    hostFetch.mockImplementation(async () => new Response(JSON.stringify({ readings, sessions: { 'cc-1': 'a3' } })) as never)
    seed(payload({ session_id: 'cc-1' }))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    await act(async () => {})
    expect(text(tag('claude'))).toMatch(/^30%/)
    cleanup()
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(text(tag('claude'))).toMatch(/^60%/)
  })

  it.each([[69, 'ok'], [70, 'warn'], [89, 'warn'], [90, 'danger']])('a tag at %i%% used is %s', async (used, tone) => {
    await daemon([claude({ windows: [win('5h', used, NOW + 60_000)] }), codex()])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(arcTone(tag('claude'))).toBe(tone)
  })

  it('the tooltip says provider, plan, every window, the state in words and when it was read; never the account', async () => {
    await daemon([claude({ plan: 'max', state: 'login_expired', label: 'me@example.com', at: NOW - 3_600_000, windows: [win('5h', 24, NOW + 60_000), { kind: 'model', label: 'Fable', minutes: 10080, percent_used: 50, at: NOW }] }), codex({ state: 'rate_limited' })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    const title = tag('claude').title
    expect(title).toContain('Claude max')
    expect(title).toContain('5-hour limit: 76% left (24% used) — resets in 1m')
    expect(title).toContain('Fable: 50% left (50% used)')
    expect(title).toContain('Login expired')
    expect(title).toMatch(/Read at \d\d:\d\d/)
    expect(tag('claude').getAttribute('aria-label')).toBe(title)
    expect(tag('codex').title).toContain('Rate limited')
    expect(document.body.innerHTML).not.toContain('me@example.com')
  })

  it('a login waiting for its CLI says which one, in calm words', async () => {
    await daemon([claude({ state: 'login_stale' }), codex({ state: 'login_stale' }), codex({ provider: 'grok', account_id: 'g', state: 'login_stale' })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(tag('claude').title).toContain('Updates the next time Claude Code runs')
    expect(tag('codex').title).toContain('Updates the next time Codex runs')
    expect(tag('grok').title).toContain('Updates the next time Grok runs')
  })

  it('a state this App does not know keeps the numbers and says nothing; only error reads as one', async () => {
    await daemon([claude({ state: 'invented_later' }), codex({ state: 'error' })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(tag('claude').title).toContain('left')
    expect(tag('claude').title).not.toMatch(/Could not|invented_later|status\.quota/)
    expect(tag('codex').title).toContain('Could not')
  })

  it.each([['one provider: the rings', [], 'status-seg-usage-seven-day'], ['two: the tag', [codex()], 'status-quota-claude']])('%s say in the tooltip that the login cannot be read, and how old the numbers are', async (_n, others, id) => {
    await daemon([claude({ state: 'login_unreadable', at: NOW - 3_600_000 }), ...others])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    const title = screen.getByTestId(id).title
    expect(title).toContain('Could not read the login'); expect(title).toContain('Read at')
  })

  it('the tightest window moves on when its reset passes; once all have passed the tag stays, at 100% left, with no countdown', async () => {
    await daemon([claude({ windows: [win('5h', 95, NOW + 60_000), win('7d', 40, NOW + 3 * 3_600_000)] }), codex()])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(text(tag('claude'))).toBe('5%1m')
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60_000) })
    expect(text(tag('claude'))).toBe('60%2h58m')
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 3_600_000) })
    expect(text(tag('claude'))).toBe('100%')
  })

  it('Claude with no usable window leaves Codex alone, still as a tag; a provider the App has no logo for gets the gauge and its own name', async () => {
    await daemon([claude({ windows: [] }), codex()])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(tag('codex')).toBeTruthy()
    expect(screen.queryByTestId('status-seg-usage-five-hour')).toBeNull()
    cleanup(); clearHostQuotaState()
    await daemon([claude(), codex({ provider: 'zed' })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(tag('zed').querySelector('svg')).toBeTruthy()
    expect(tag('zed').title.startsWith('zed')).toBe(true)
  })

  it('Gemini and Grok tags carry their own logo, not the gauge', async () => {
    await daemon([claude(), codex({ provider: 'gemini' }), codex({ provider: 'grok', account_id: 'c' })])
    render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(tag('gemini').querySelector('[data-testid="gemini-logo"]')).toBeTruthy()
    expect(tag('grok').querySelector('[data-testid="grok-logo"]')).toBeTruthy()
  })

  it('readings without any window do not replace the statusLine\'s own rings; those become the button', async () => {
    useAgentStore.setState({ ccStatus: { [compositeKey('h1', 's1')]: { receivedAt: NOW, raw: payload({ rate_limits: { five_hour: { used_percentage: 70, resets_at: (NOW + 60_000) / 1000 } } }) } } })
    await daemon([codex({ state: 'api_key', windows: [] })])
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    await act(async () => {})
    expect(screen.queryByTestId('status-quota-codex')).toBeNull()
    expect(screen.getByTestId('status-quota-button')).toContainElement(screen.getByTestId('status-seg-usage-five-hour'))
  })

  it('the countdown drops first on a narrow window; the deck row keeps the tag and drops only the countdown', async () => {
    await daemon([claude(), codex()])
    const { container } = render(<><HostQuotaSegments hostId="h1" /><HostQuotaSegments hostId="h1" keep /></>)
    await act(async () => {})
    const [bar, deck] = screen.getAllByTestId('status-usage')
    expect(bar.className).toContain('max-[700px]:hidden')
    expect(deck.className).not.toContain('max-[')
    expect(bar.querySelector('[data-testid="status-quota-resets"]')!.className).toContain('max-[900px]:hidden')
    expect(deck.querySelector('[data-testid="status-quota-claude"]')!.className).not.toContain('max-[')
    expect(deck.querySelector('[data-testid="status-quota-resets"]')!.className).toContain('max-[700px]:hidden')
    expect(hostFetch).toHaveBeenCalledTimes(1) // both places, one request
    expect(container).toBeTruthy()
  })

  it('a worker shows no quota from a daemon without quota.v1, or while nothing has been read; a session bar falls back to its statusLine then', async () => {
    useNexHostStore.setState({ byHost: { h1: { daemonCapabilities: [] } } } as never)
    const { container } = render(<HostQuotaSegments hostId="h1" />)
    await act(async () => {})
    expect(container.innerHTML).toBe('')
    expect(hostFetch).not.toHaveBeenCalled()
    cleanup()
    await daemon([claude()], new Promise(() => {})) // asked, not yet answered
    seed(payload())
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe('76%')
  })

  it('a bar with no statusLine of its own still shows the daemon\'s numbers', async () => {
    await daemon([claude(), codex()])
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    await act(async () => {})
    expect(tag('codex')).toBeTruthy()
  })
})

describe('UsageSegment missing value (status row)', () => {
  const base = { testId: 'seg', icon: Clock, ring: 'remaining' as const, number: 'remaining' as const, title: 'tip' }
  it('a null used reads the dash, with no ring and no percent sign', () => {
    render(<UsageSegment {...base} used={null} />)
    const seg = screen.getByTestId('seg')
    expect(seg.textContent).toBe('—')
    expect(seg.querySelector('[data-testid="usage-ring-arc"]')).toBeNull()
    expect(seg.title).toBe('tip')
    expect(seg.dataset.missing).toBe('true')
  })
  it('0 and a missing value are different: 0 used is 100% left with a full ring', () => {
    render(<UsageSegment {...base} used={0} />)
    const seg = screen.getByTestId('seg')
    expect(seg.textContent).toBe('100%')
    expect(seg.dataset.missing).toBeUndefined()
    expect(seg.querySelector('[data-testid="usage-ring-arc"]')!.getAttribute('data-shown')).toBe('100')
  })
  it('a present value keeps the ring rules (93 used, ring used -> 93 lit, number 7%)', () => {
    render(<UsageSegment {...base} ring="used" used={93} />)
    const seg = screen.getByTestId('seg')
    expect(seg.textContent).toBe('7%')
    const arc = seg.querySelector('[data-testid="usage-ring-arc"]')!
    expect(arc.getAttribute('data-shown')).toBe('93')
    expect(arc.getAttribute('data-tone')).toBe('danger')
  })
})

describe('window reset (resets_at passed)', () => {
  const lim = (pct: number, resetsAtMs?: number) => ({
    rate_limits: { five_hour: { used_percentage: pct, ...(resetsAtMs === undefined ? {} : { resets_at: resetsAtMs / 1000 }) } },
  })
  const arc = () => screen.getByTestId('status-seg-usage-five-hour').querySelector('[data-testid="usage-ring-arc"]')!

  it('flips to 0% used / 100% left when the clock crosses resets_at', () => {
    seed(lim(95, NOW + 30_000))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe('5%')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe('100%')
    expect(arc().getAttribute('data-used')).toBe('0')
    expect(arc().getAttribute('data-tone')).toBe('ok')
  })
  it('already past resets_at shows 0% used from the first render', () => {
    seed(lim(95, NOW - 1000))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe('100%')
    expect(arc().getAttribute('data-used')).toBe('0')
  })
  it('no resets_at keeps the original value', () => {
    seed(lim(95))
    render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    expect(screen.getByTestId('status-seg-usage-five-hour').textContent).toBe('5%')
  })
  it('clears its reset timer on unmount', () => {
    seed(lim(95, NOW + 3_600_000))
    const { unmount } = render(<CcUsageSegments hostId="h1" sessionCode="s1" />)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
