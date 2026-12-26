// spa/src/components/status/UsageSegments.tsx — the usage readouts both status bars share: the context window and
// the 5-hour / weekly limits. `CcUsageSegments` reads a terminal session's context plus the host's freshest 5h / 7d (`usageFor`); nothing dims for age (user 2026-10-12);
// `HostQuotaSegments` is a worker pane's. The limits come from `QuotaSegments`: the host daemon's readings (`useHostQuota`), a ring pair
// when only Claude is logged in, one tag per provider when there are more. All draw through `UsageSegment`, so a
// percentage looks the same wherever it comes from. Hidden when there is nothing to show.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { UsageSegment } from './UsageSegment'
import { QuotaPanel } from './QuotaPanel'
import { useNowEvery } from '../../hooks/useNowEvery'
import { keepFocus } from '../../lib/keep-focus'
import { PROVIDER_AGENT, PROVIDER_NAME, quotaWindowTitle, stateText, windowTitle, type T } from '../../lib/quota/text'
import { useAgentStore } from '../../stores/useAgentStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { peekHostQuotaSessions, useHostQuota } from '../../hooks/useHostQuota'
import { getAgentIcon } from '../../lib/agent-icons'
import { byProvider, viewOf, tightest, type QuotaReading } from '../../lib/quota/quota'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import {
  formatResetsIn, remainingPct, rolledOver, usageFor, usedPct,
  type UsageWindow,
} from '../../lib/usage-display'
import { Brain, CalendarBlank, Clock, Gauge } from '@phosphor-icons/react'

/** A clock that also ticks once when the nearest upcoming reset time is crossed (one timer, cleared on unmount; no polling). */
function useResetClock(windows: Array<UsageWindow | null>): number {
  const [clock, setClock] = useState(() => Date.now())
  const nexts = windows.map((w) => w?.resetsAtMs ?? null).filter((m): m is number => m !== null && m > clock)
  const next = nexts.length ? Math.min(...nexts) : null
  useEffect(() => {
    if (next === null) return
    const id = setTimeout(() => setClock(Date.now()), Math.min(Math.max(next - Date.now(), 0) + 50, 2_000_000_000))
    return () => clearTimeout(id)
  }, [next])
  return clock
}

/** The 5h and 7d rings; shared by both bars. */
function LimitSegments({ fiveHour: fiveHourIn, sevenDay: sevenDayIn, now: nowIn, idPrefix, narrow, note = [] }: {
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
  now: number
  idPrefix: string
  /** The class that lets the segment drop out of a narrow window ('' = it stays). */
  narrow: string
  /** More tooltip lines: a daemon reading's `readingNote`. */
  note?: string[]
}) {
  const t = useI18nStore((s) => s.t)
  const now = Math.max(nowIn, useResetClock([fiveHourIn, sevenDayIn]))
  const fiveHour = rolledOver(fiveHourIn, now)
  const sevenDay = rolledOver(sevenDayIn, now)
  return (
    <>
      {fiveHour && (
        <UsageSegment
          testId={`${idPrefix}-five-hour`}
          icon={Clock}
          used={fiveHour.pct}
          ring="remaining"
          number="remaining"
          title={[windowTitle(t, 'status.usage.five_hour', fiveHour, now), ...note].join('\n')}
          className={narrow}
        />
      )}
      {sevenDay && (
        <UsageSegment
          testId={`${idPrefix}-seven-day`}
          icon={CalendarBlank}
          used={sevenDay.pct}
          ring="remaining"
          number="remaining"
          title={[windowTitle(t, 'status.usage.seven_day', sevenDay, now), ...note].join('\n')}
          className={narrow}
        />
      )}
    </>
  )
}

/** What the bottom bar does on a narrow window (the limit rings drop out); a status row keeps them (its text gives way instead). */
const BAR_NARROW = 'max-[700px]:hidden'

/** What went wrong with the last look, if anything, and when the numbers were read. */
function readingNote(t: T, r: QuotaReading, now: number): string[] {
  const lines: string[] = []
  const state = stateText(t, r.provider, r.state)
  if (state) lines.push(state)
  if (r.at) lines.push(t('status.quota.read_at', { time: formatHandoffTime(r.at, now) }))
  return lines
}

function quotaTitle(t: T, r: QuotaReading, now: number): string {
  const lines = [[PROVIDER_NAME[r.provider] ?? r.provider, r.plan].filter(Boolean).join(' ')]
  return [...lines, ...r.windows.map((w) => quotaWindowTitle(t, w, now)), ...readingNote(t, r, now)].join('\n')
}

/** One provider's tightest window: icon, ring, what is left and when it resets. Only the colour warns; an old reading is not dimmed. */
function QuotaTag({ reading, now, keep }: { reading: QuotaReading; now: number; keep: boolean }) {
  const t = useI18nStore((s) => s.t)
  const ccVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexVariant = useUISettingsStore((s) => s.codexIconVariant)
  const tight = tightest(reading, now)
  const icon = getAgentIcon(PROVIDER_AGENT[reading.provider] ?? '', { ccVariant, codexVariant }) ?? Gauge
  const left = tight?.view.resetsAtMs == null ? null : formatResetsIn(tight.view.resetsAtMs, now)
  return (
    <UsageSegment
      testId={`status-quota-${reading.provider}`}
      icon={icon}
      used={tight?.view.pct ?? null}
      ring="remaining"
      number="remaining"
      title={quotaTitle(t, reading, now)}
      tail={left && <span data-testid="status-quota-resets" className={`text-text-secondary ${keep ? 'max-[700px]:hidden' : 'max-[900px]:hidden'}`}>{left}</span>}
      className={keep ? '' : BAR_NARROW}
    />
  )
}

/** The providers worth a segment, see `byProvider`; Claude's is the account of the terminal session `sessionCode` runs, when known. */
function useShownQuota(hostId: string, sessionCode?: string | null): QuotaReading[] {
  const readings = useHostQuota(hostId)
  const raw = useAgentStore((s) => (sessionCode ? s.ccStatus[`${hostId}:${sessionCode}`]?.raw : undefined))
  const claudeSession = typeof raw?.session_id === 'string' ? raw.session_id : ''
  // the sessions come with the readings, so a new answer is a new `readings`
  return useMemo(() => byProvider(readings ?? [], peekHostQuotaSessions(hostId)[claudeSession]), [readings, hostId, claudeSession])
}

/** The limits as one button: it opens the list of every account on every connected host. Looks as the bare segments did. */
function QuotaButton({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-testid="status-quota-button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onMouseDown={keepFocus}
        onClick={() => setOpen((o) => !o)}
        className={`flex shrink-0 items-center gap-2 rounded cursor-pointer hover:bg-surface-hover ${className}`}
      >
        {children}
      </button>
      {open && <QuotaPanel anchorRef={ref} onClose={() => setOpen(false)} />}
    </>
  )
}

/**
 * The limits of one host. The host daemon's readings when it has any: Claude alone as the 5h / weekly ring pair, two providers or
 * more as one tag each. Without them (an older daemon, nothing read yet) `fallback`, the statusLine's own 5h / 7d.
 */
function QuotaSegments({ hostId, sessionCode, fallback, keep }: { hostId: string; sessionCode?: string | null; fallback: { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null } | null; keep: boolean }) {
  const t = useI18nStore((s) => s.t)
  const shown = useShownQuota(hostId, sessionCode)
  const tick = useNowEvery()
  const clock = useResetClock(shown.flatMap((r) => r.windows.map((w) => viewOf(w, 0))))
  const now = Math.max(tick, clock)
  const narrow = keep ? '' : BAR_NARROW
  const numbers = shown.some((r) => r.windows.length > 0)
  if (!numbers && (fallback?.fiveHour || fallback?.sevenDay)) {
    const rings = <LimitSegments {...fallback} now={tick} idPrefix="status-seg-usage" narrow={narrow} />
    return shown.length > 0 ? <QuotaButton className={narrow}>{rings}</QuotaButton> : rings
  }
  if (shown.length === 0) return null
  if (numbers && shown.length === 1 && shown[0].provider === 'claude') {
    const of = (kind: string) => { const w = shown[0].windows.find((x) => x.kind === kind); return w ? viewOf(w, 0) : null }
    return <QuotaButton className={narrow}><LimitSegments fiveHour={of('5h')} sevenDay={of('7d')} now={now} idPrefix="status-seg-usage" narrow={narrow} note={readingNote(t, shown[0], now)} /></QuotaButton>
  }
  return <QuotaButton className={narrow}>{shown.map((r) => <QuotaTag key={r.provider} reading={r} now={now} keep={keep} />)}</QuotaButton>
}

/**
 * A terminal session's context window and rate limits, from its latest Claude Code statusLine snapshot.
 * `keep`: the deck's status row — the rings never hide for width.
 */
export function CcUsageSegments({ hostId, sessionCode, keep = false }: { hostId: string | null; sessionCode: string | null; keep?: boolean }) {
  const t = useI18nStore((s) => s.t)
  const ccStatus = useAgentStore((s) => s.ccStatus)
  const hasQuota = useShownQuota(hostId ?? '').length > 0
  const usage = hostId && sessionCode ? usageFor(hostId, sessionCode, ccStatus) : null
  if (!hostId || (!usage && !hasQuota)) return null
  const context = usage?.context ?? null

  return (
    <div data-testid="status-usage" className={`flex shrink-0 items-center gap-2 ${keep ? '' : context !== null ? 'max-[600px]:hidden' : BAR_NARROW}`}>
      {context !== null && (
        <UsageSegment
          testId="status-seg-usage-context"
          icon={Brain}
          used={context}
          ring="used"
          number="remaining"
          title={t('status.usage.context', { left: remainingPct(context), pct: usedPct(context) })}
          className={keep ? '' : 'max-[600px]:hidden'}
        />
      )}
      <QuotaSegments hostId={hostId} sessionCode={sessionCode} fallback={usage && { fiveHour: usage.fiveHour, sevenDay: usage.sevenDay }} keep={keep} />
    </div>
  )
}

/** A worker pane's limits: the host daemon's readings only (no fallback: a statusLine belongs to a tmux session). */
export function HostQuotaSegments({ hostId, keep = false }: { hostId: string; keep?: boolean }) {
  if (useShownQuota(hostId).length === 0) return null
  return (
    <div data-testid="status-usage" className={`flex shrink-0 items-center gap-2 ${keep ? '' : BAR_NARROW}`}>
      <QuotaSegments hostId={hostId} fallback={null} keep={keep} />
    </div>
  )
}
