// spa/src/components/team/TeamSeatLight.tsx — a seat's light on its agent icon (team panel v2). It sits on the same 16 px icon as the tab rows' dot, so it is drawn from the tab rows' overlay dot (`overlay-dot.ts`, shared with TabStatusIndicator):
// the same size, ring width and place (`SEAT_LIGHT_POSITION`, which the wrappers in the team row and the personal card put on their absolute box). The same status, unread tint and "lights off" rule as the tab rows
// (TabStatusIndicator, TabIcon); a seat with no known status shows no dot, and an error is the tab rows' warning diamond rather than a dot.
import { STATUS_COLORS } from '../status-colors'
import { WarningDiamond } from '@phosphor-icons/react'
import { OVERLAY_DOT, OVERLAY_ERROR, OVERLAY_RING } from '../overlay-dot'
import { useSessionAgentIndicator } from '../../hooks/useSessionAgentIndicator'
import { useI18nStore } from '../../stores/useI18nStore'
import { lightNoteTitle, staleLightProps } from '../../lib/agent-lights/light-note'
import { TitledLight } from '../TitledLight'

const UNREAD_COLOR = '#ef4444'

/** The ring is the row's background: the row sets `--seat-ring` for its normal, hover and active looks. */
export function TeamSeatLight({ hostId, sessionCode }: { hostId: string; sessionCode: string }) {
  const { agentStatus, isUnread, tabIndicatorStyle, lightNote } = useSessionAgentIndicator(hostId, sessionCode)
  const t = useI18nStore((s) => s.t)
  if (agentStatus === undefined || tabIndicatorStyle === 'icon') return null // lights off: the icon-only setting
  const isStale = agentStatus === 'running' && lightNote?.kind === 'stale'
  const tinted = isUnread && agentStatus !== 'waiting' && agentStatus !== 'error' && !isStale // unread never overrides ask, error or a stale run
  if (agentStatus === 'error') {
    // An error is the tab rows' warning diamond, not a dot. The box this sits in is already at the dot's place, so the diamond is offset by what separates the two places.
    return (
      <TitledLight title={lightNote?.kind === 'failed' ? lightNoteTitle(lightNote, t) : undefined}>
        <WarningDiamond
          data-testid="team-panel-light-error"
          size={OVERLAY_ERROR.size}
          weight="fill"
          color={STATUS_COLORS.error}
          style={{ position: 'absolute', top: OVERLAY_ERROR.top - OVERLAY_DOT.top, right: OVERLAY_ERROR.right - OVERLAY_DOT.right, filter: 'drop-shadow(0 0 1px var(--seat-ring, var(--surface-secondary)))' }}
        />
      </TitledLight>
    )
  }
  const isInterrupted = agentStatus === 'idle' && lightNote?.kind === 'interrupted'
  const label = isInterrupted ? lightNoteTitle(lightNote, t) : undefined
  const color = tinted ? UNREAD_COLOR : STATUS_COLORS[isStale ? 'waiting' : agentStatus]
  return (
    <span
      key={isStale ? lightNote.receivedAt : undefined} // as in TabStatusIndicator
      data-testid={isInterrupted ? 'team-panel-light-interrupted' : isStale ? 'team-panel-light-stale' : 'team-panel-light-dot'}
      data-status={agentStatus}
      {...(isInterrupted ? { role: 'img', 'aria-label': label, title: label } : isStale ? staleLightProps(lightNote, t) : {})}
      className={`block ${isInterrupted ? '' : 'rounded-full'} ${agentStatus === 'running' && !isStale && !tinted ? 'animate-breathe' : ''}`}
      style={{ width: OVERLAY_DOT.size, height: OVERLAY_DOT.size, ...(isStale ? { border: `1px dashed ${color}`, backgroundColor: 'transparent' } : { backgroundColor: color }), boxShadow: `0 0 0 ${OVERLAY_RING}px var(--seat-ring, var(--surface-secondary))`, borderRadius: isInterrupted ? 1 : undefined }}
    />
  )
}
