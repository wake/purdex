// spa/src/components/TabStatusIndicator.tsx
import { HandPalm, WarningDiamond } from '@phosphor-icons/react'
import type { AgentStatus } from '../stores/useAgentStore'
import { STATUS_COLORS } from './status-colors'
import { OVERLAY_DOT, OVERLAY_ERROR, OVERLAY_RING } from './overlay-dot'
import { useI18nStore } from '../stores/useI18nStore'
import { lightNoteTitle, staleLightProps, type LightNote } from '../lib/agent-lights/light-note'
import { TitledLight } from './TitledLight'

/** Render mode — orthogonal to the tab-level indicator style. */
export type IndicatorRenderMode = 'overlay' | 'replace'

interface Props {
  status: AgentStatus | undefined
  mode: IndicatorRenderMode
  isActive: boolean
  isUnread?: boolean
  /**
   * A live worker waiting on a permission request (useTabDisplay's `isAwaitingApproval`): a waiting light — whatever
   * `status` says, which may not have caught up yet — plus a warning-coloured HandPalm, with 「等待核准」 as the
   * tooltip and accessible name. The light keeps its exact geometry (a request arriving or being answered never
   * moves or resizes it): overlay keeps the waiting dot and adds the hand immediately to its left; replace draws the
   * hand inside the dot's own 8×8 slot. Unread never overrides ask: in overlay (single-dot) the waiting dot stays yellow even when unread (unread tints
   * only running / idle); replace shows the caller's separate pip. The hand itself stays the warning colour.
   */
  awaitingApproval?: boolean
  /** What the light says beyond its status: a square for an interrupted turn, a dashed circle for a stale run, the reason on the failure diamond. */
  note?: LightNote
}

const UNREAD_COLOR = '#ef4444'

/** The 「等待核准」 hand in overlay mode: this size, 1px left of the dot, on the dot's top line. */
const OVERLAY_HAND_SIZE = 8
const OVERLAY_HAND_RIGHT = OVERLAY_DOT.right + OVERLAY_DOT.size + 1
/** The replace-mode slot (the dot itself, or the hand drawn in its place). */
const REPLACE_SLOT = 8

export function TabStatusIndicator({ status, mode, isActive, isUnread = false, awaitingApproval = false, note }: Props) {
  const t = useI18nStore((s) => s.t)
  const shown: AgentStatus | undefined = awaitingApproval ? 'waiting' : status
  if (shown === undefined) return null

  const isRunning = shown === 'running'
  const isError = shown === 'error'
  const awaitingLabel = awaitingApproval ? t('executions.activity.awaiting_approval') : ''
  // A note that does not match the status is ignored, so a stale one from a caller never draws.
  const isInterrupted = shown === 'idle' && note?.kind === 'interrupted'
  const interruptedLabel = isInterrupted ? lightNoteTitle(note, t) : undefined
  const failedLabel = isError && note?.kind === 'failed' ? lightNoteTitle(note, t) : undefined
  const isStale = isRunning && note?.kind === 'stale'
  // The square is the dot without its rounding.
  const dotTestId = isInterrupted ? 'tab-status-interrupted' : isStale ? 'tab-status-stale' : 'tab-status-indicator'
  // A new report is a new span: the pointer's minutes are written past React (staleLightProps) and must not outlive it.
  const dotKey = isStale ? note.receivedAt : undefined
  const dotShape = isInterrupted ? '' : 'rounded-full'
  const labelProps = isInterrupted ? { role: 'img', 'aria-label': interruptedLabel, title: interruptedLabel }
    : isStale ? staleLightProps(note, t) : {}
  const fill = (color: string) => isStale
    ? { border: `1px dashed ${color}`, backgroundColor: 'transparent' }
    : { backgroundColor: color }

  if (mode === 'overlay') {
    const ringColor = isActive
      ? 'var(--surface-active)'
      : 'var(--surface-secondary)'

    if (isError) {
      return (
        <TitledLight title={failedLabel}>
          <WarningDiamond
            data-testid="tab-status-error"
            size={OVERLAY_ERROR.size}
            weight="fill"
            color={STATUS_COLORS.error}
            style={{
              position: 'absolute',
              top: OVERLAY_ERROR.top,
              right: OVERLAY_ERROR.right,
              filter: `drop-shadow(0 0 1px ${ringColor})`,
            }}
          />
        </TitledLight>
      )
    }

    // Unread never overrides ask or a stale run: both stay yellow; unread tints only running / idle.
    const tintUnread = isUnread && shown !== 'waiting' && !isStale
    const color = tintUnread ? UNREAD_COLOR : STATUS_COLORS[isStale ? 'waiting' : shown]
    const dot = (
      <span
        key={dotKey}
        data-testid={dotTestId}
        {...labelProps}
        className={`${dotShape} flex-shrink-0 ${isRunning && !isStale && !tintUnread ? 'animate-breathe' : ''}`}
        style={{
          width: `${OVERLAY_DOT.size}px`,
          height: `${OVERLAY_DOT.size}px`,
          position: 'absolute',
          top: OVERLAY_DOT.top,
          right: OVERLAY_DOT.right,
          ...fill(color),
          boxShadow: `0 0 0 ${OVERLAY_RING}px ${ringColor}`,
          borderRadius: isInterrupted ? 1 : undefined,
        }}
      />
    )
    if (!awaitingApproval) return dot

    // `display: contents`: the wrapper makes no box, so the dot and the hand both position against the icon slot
    // exactly as the bare dot does — while hovering either one still finds the wrapper's title.
    return (
      <span
        data-testid="tab-status-awaiting"
        role="img"
        aria-label={awaitingLabel}
        title={awaitingLabel}
        style={{ display: 'contents' }}
      >
        {dot}
        <HandPalm
          data-testid="tab-status-awaiting-hand"
          size={OVERLAY_HAND_SIZE}
          weight="fill"
          color={STATUS_COLORS.waiting}
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: OVERLAY_DOT.top,
            right: OVERLAY_HAND_RIGHT,
            filter: `drop-shadow(0 0 1px ${ringColor})`,
          }}
        />
      </span>
    )
  }

  // replace mode (dot-only / icon+dot)
  if (awaitingApproval) {
    return (
      <span
        data-testid="tab-status-awaiting"
        role="img"
        aria-label={awaitingLabel}
        title={awaitingLabel}
        className="inline-flex flex-shrink-0"
        style={{ width: `${REPLACE_SLOT}px`, height: `${REPLACE_SLOT}px` }}
      >
        <HandPalm
          data-testid="tab-status-awaiting-hand"
          size={REPLACE_SLOT}
          weight="fill"
          color={STATUS_COLORS.waiting}
          aria-hidden="true"
        />
      </span>
    )
  }

  if (isError) {
    return (
      <TitledLight title={failedLabel}>
        <WarningDiamond
          data-testid="tab-status-error"
          size={14}
          weight="fill"
          color={STATUS_COLORS.error}
          className="flex-shrink-0"
        />
      </TitledLight>
    )
  }

  return (
    <span
      key={dotKey}
      data-testid={dotTestId}
      {...labelProps}
      className={`${dotShape} flex-shrink-0 ${isRunning && !isStale ? 'animate-breathe' : ''}`}
      style={{
        width: `${REPLACE_SLOT}px`,
        height: `${REPLACE_SLOT}px`,
        ...fill(STATUS_COLORS[isStale ? 'waiting' : shown]),
        borderRadius: isInterrupted ? 1 : undefined,
      }}
    />
  )
}
