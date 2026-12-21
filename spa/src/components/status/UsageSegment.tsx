// spa/src/components/status/UsageSegment.tsx — one usage readout: icon + ring + percentage. Shared by the status bars and the quota list.
import type { ComponentType, ReactNode } from 'react'
import { remainingPct, ringGeometry, ringTransform, usedPct, type UsageTone } from '../../lib/usage-display'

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
export function Ring({ used, mode }: { used: number; mode: UsageMode }) {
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
