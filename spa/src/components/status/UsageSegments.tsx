// spa/src/components/status/UsageSegments.tsx — the usage readouts both status bars share: the context window and
// the 5-hour / weekly limits. `CcUsageSegments` reads a terminal session's context plus the host's freshest 5h / 7d (`usageFor`); nothing dims for age (user 2026-10-12);
// `HostQuotaSegments` is a worker pane's. The limits come from `QuotaSegments`: the host daemon's readings (`useHostQuota`), a ring pair
// when only Claude is logged in, one tag per provider when there are more. All draw through `UsageSegment`, so a
// percentage looks the same wherever it comes from. Hidden when there is nothing to show.
import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react'
import { useAgentStore } from '../../stores/useAgentStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useHostQuota } from '../../hooks/useHostQuota'
import { getAgentIcon } from '../../lib/agent-icons'
import { byProvider, viewOf, tightest, type QuotaReading } from '../../lib/quota/quota'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import {
  formatResetsIn, remainingPct, ringGeometry, ringTransform, rolledOver, usageFor, usedPct,
  type UsageTone, type UsageWindow,
} from '../../lib/usage-display'
import { Brain, CalendarBlank, Clock, Gauge } from '@phosphor-icons/react'

/** Re-renders the caller every `ms` so "resets in" ages without a new snapshot arriving. */
function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

/** Ring colour per tone (on the USED share). The "ok" colour is the one to change if green gives way to neutral. */
const RING_TONE_CLASS: Record<UsageTone, string> = {
  ok: 'stroke-status-success',
  warn: 'stroke-status-warning',
  danger: 'stroke-status-error',
}

const RING_SIZE = 12
const RING_STROKE = 2.5
const RING_R = (RING_SIZE - RING_STROKE) / 2
const RING_C = 2 * Math.PI * RING_R

/** What a ring or a number shows. Context window: ring USED, number REMAINING. 5-hour / weekly limits: both REMAINING. */
export type UsageMode = 'used' | 'remaining'

function shownPct(used: number, mode: UsageMode): number {
  return mode === 'used' ? usedPct(used) : remainingPct(used)
}

/** From 12 o'clock: a `used` ring's bright arc grows counterclockwise; a `remaining` ring's runs clockwise (so it shrinks counterclockwise). Colour always follows `usageTone` of the USED share. */
function Ring({ used, mode }: { used: number; mode: UsageMode }) {
  const { sharePct: shown, direction, tone } = ringGeometry(used, mode)
  return (
    <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true" className="shrink-0">
      <circle cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_R} fill="none" strokeWidth={RING_STROKE} stroke="currentColor" className="text-border-default" />
      <circle
        data-testid="usage-ring-arc"
        data-used={usedPct(used)}
        data-shown={shown}
        data-tone={tone}
        data-direction={direction}
        className={RING_TONE_CLASS[tone]}
        cx={RING_SIZE / 2}
        cy={RING_SIZE / 2}
        r={RING_R}
        fill="none"
        strokeWidth={RING_STROKE}
        strokeDasharray={`${(shown / 100) * RING_C} ${RING_C}`}
        transform={ringTransform(RING_SIZE, direction)}
      />
    </svg>
  )
}

/** icon + ring + % (each used or remaining per `ring` / `number`). No text label: the tooltip (and aria-label) names which limit this is. */
export function UsageSegment({ testId, icon: IconCmp, used, ring, number, title, tail, className = '' }: {
  testId: string
  icon: ComponentType<{ size: number; className?: string }>
  /** Used share, 0-100. Colour always follows it. `null` = no value: draws icon + 「—」 (never 0 %); only the status row passes it, the bars still hide a missing segment themselves. */
  used: number | null
  /** What the ring shows: 'used' fills with the used share, 'remaining' with what is left. */
  ring: UsageMode
  /** What the number shows. */
  number: UsageMode
  title: string
  /** After the number: a tag's reset countdown. */
  tail?: ReactNode
  className?: string
}) {
  if (used === null) {
    return (
      <span data-testid={testId} data-missing="true" role="img" title={title} aria-label={title}
        className={`flex shrink-0 items-center gap-1 select-none text-text-secondary ${className}`}>
        <IconCmp size={10} />
        <span>—</span>
      </span>
    )
  }
  return (
    <span
      data-testid={testId}
      role="img"
      title={title}
      aria-label={title}
      className={`flex shrink-0 items-center gap-1 tabular-nums select-none ${className}`}
    >
      <IconCmp size={10} className="text-text-secondary" />
      <Ring used={used} mode={ring} />
      <span className="text-text-secondary">{shownPct(used, number)}%</span>
      {tail}
    </span>
  )
}

type T = (key: string, params?: Record<string, string | number>) => string

function windowTitle(t: T, nameKey: string, w: UsageWindow, now: number, name = ''): string {
  const parts = [t(nameKey, { left: remainingPct(w.pct), pct: usedPct(w.pct), name })]
  const left = w.resetsAtMs === null ? null : formatResetsIn(w.resetsAtMs, now)
  if (left) parts.push(t('status.usage.resets_in', { time: left }))
  return parts.join(' — ')
}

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

const PROVIDER_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grok: 'Grok' }
// A provider's usage is read under the agent type its icon is registered by.
const PROVIDER_AGENT: Record<string, string> = { claude: 'cc', codex: 'codex' }
const WINDOW_KEY: Record<string, string> = { '5h': 'status.usage.five_hour', '7d': 'status.usage.seven_day', '30d': 'status.quota.window_30d' }

const STATE_WORDS = new Set(['login_expired', 'login_unreadable', 'rate_limited'])

/** What went wrong with the last look, if anything, and when the numbers were read. */
function readingNote(t: T, r: QuotaReading, now: number): string[] {
  const lines: string[] = []
  if (r.state !== 'ok' && r.state !== 'api_key') lines.push(t(`status.quota.state.${STATE_WORDS.has(r.state) ? r.state : 'error'}`))
  if (r.at) lines.push(t('status.quota.read_at', { time: formatHandoffTime(r.at, now) }))
  return lines
}

function quotaTitle(t: T, r: QuotaReading, now: number): string {
  const lines = [[PROVIDER_NAME[r.provider] ?? r.provider, r.plan].filter(Boolean).join(' ')]
  for (const w of r.windows) {
    const key = WINDOW_KEY[w.kind]
    lines.push(windowTitle(t, key ?? 'status.quota.window_named', viewOf(w, now), now, w.label ?? w.kind))
  }
  return [...lines, ...readingNote(t, r, now)].join('\n')
}

/** One provider's tightest window: icon, ring, what is left and when it resets. Only the colour warns; an old reading is not dimmed. */
function QuotaTag({ reading, now, keep }: { reading: QuotaReading; now: number; keep: boolean }) {
  const t = useI18nStore((s) => s.t)
  const ccVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexVariant = useUISettingsStore((s) => s.codexIconVariant)
  const tight = tightest(reading, now)
  if (!tight) return null
  const icon = getAgentIcon(PROVIDER_AGENT[reading.provider] ?? '', { ccVariant, codexVariant }) ?? Gauge
  const left = tight.view.resetsAtMs === null ? null : formatResetsIn(tight.view.resetsAtMs, now)
  return (
    <UsageSegment
      testId={`status-quota-${reading.provider}`}
      icon={icon}
      used={tight.view.pct}
      ring="remaining"
      number="remaining"
      title={quotaTitle(t, reading, now)}
      tail={left && <span data-testid="status-quota-resets" className={`text-text-secondary ${keep ? 'max-[700px]:hidden' : 'max-[900px]:hidden'}`}>{left}</span>}
      className={keep ? '' : BAR_NARROW}
    />
  )
}

/** The providers worth a segment: the host daemon's readings that have a window. */
function useShownQuota(hostId: string): QuotaReading[] {
  const readings = useHostQuota(hostId)
  return useMemo(() => (readings ? byProvider(readings) : []), [readings])
}

/**
 * The limits of one host. The host daemon's readings when it has any: Claude alone as the 5h / weekly ring pair, two providers or
 * more as one tag each. Without them (an older daemon, nothing read yet) `fallback`, the statusLine's own 5h / 7d.
 */
function QuotaSegments({ hostId, fallback, keep }: { hostId: string; fallback: { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null } | null; keep: boolean }) {
  const t = useI18nStore((s) => s.t)
  const shown = useShownQuota(hostId)
  const tick = useNow()
  const clock = useResetClock(shown.flatMap((r) => r.windows.map((w) => viewOf(w, 0))))
  const now = Math.max(tick, clock)
  const narrow = keep ? '' : BAR_NARROW
  if (shown.length === 0) return fallback ? <LimitSegments {...fallback} now={tick} idPrefix="status-seg-usage" narrow={narrow} /> : null
  if (shown.length === 1 && shown[0].provider === 'claude') {
    const of = (kind: string) => { const w = shown[0].windows.find((x) => x.kind === kind); return w ? viewOf(w, 0) : null }
    return <LimitSegments fiveHour={of('5h')} sevenDay={of('7d')} now={now} idPrefix="status-seg-usage" narrow={narrow} note={readingNote(t, shown[0], now)} />
  }
  return <>{shown.map((r) => <QuotaTag key={r.provider} reading={r} now={now} keep={keep} />)}</>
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
      <QuotaSegments hostId={hostId} fallback={usage && { fiveHour: usage.fiveHour, sevenDay: usage.sevenDay }} keep={keep} />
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
