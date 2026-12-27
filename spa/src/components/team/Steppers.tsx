// spa/src/components/team/Steppers.tsx — the − N + steppers of the team settings (journal v5 §3.9).
//
// CapStepper: the team's member cap (`PUT /api/team/max-members`, moved from the unattended panel to the team settings).
// − stops at max(1, members in use), + at 8 (9 against a host with team.max_members.v2); one request per team at a time (the buttons are disabled meanwhile); no
// optimistic number: it shows the roster's `max_members`.
import { useI18nStore } from '../../stores/useI18nStore'
import { useHostStore } from '../../stores/useHostStore'
import { useHostLookResolver } from '../../lib/host-look'
import { setMaxMembers, teamKey, useMaxMembersStore } from '../../lib/team/max-members'
import { maxMembersMax, MAX_MEMBERS_MIN } from '../../lib/team/types'
import { useUnattendedStore } from '../../stores/useUnattendedStore'
import type { TeamRoster } from '../../lib/team/roster'
import { NumberField } from './NumberField'

const STEP_BTN = 'w-5 h-5 inline-flex items-center justify-center rounded text-text-secondary hover:text-text-primary hover:bg-surface-hover cursor-pointer disabled:opacity-30 disabled:pointer-events-none'

/** A − / + button. When it is off for a rule (not merely busy), the reason shows on hover: the title sits on a wrapper, since a disabled button gets no hover. */
export function StepButton({ sign, label, disabled, reason, onClick, testId }: { sign: string; label: string; disabled: boolean; reason?: string; onClick: () => void; testId?: string }) {
  return (
    <span title={disabled ? reason : undefined} data-testid="step-reason" data-reason={disabled && reason ? reason : undefined} className="inline-flex">
      <button type="button" data-testid={testId} aria-label={label} title={disabled ? reason : undefined} disabled={disabled} onClick={onClick} className={STEP_BTN}>{sign}</button>
    </span>
  )
}

/**
 * `team` must carry its cap and its usage (`hasCap`, team-settings.ts); `label` names the team (the toasts', and the buttons' and the box's accessible names, with the host's after it when there is more than one host); `labelText` is the text before the number (default 「上限」).
 * The buttons read "Decrease <labelText> (<label>)": two teams on one screen must not both have a 「調低上限」 for a screen reader or voice control (#3611).
 */
export function CapStepper({ hostId, team, label, labelText, labelClass = 'text-text-muted' }: { hostId: string; team: TeamRoster; label: string; labelText?: string; labelClass?: string }) {
  const t = useI18nStore((s) => s.t)
  // With more than one host the same team name can be on two of them, and the host heading above is no part of a button's name: the subject says the host too.
  const lookOf = useHostLookResolver()
  const manyHosts = useHostStore((s) => s.hostOrder.length > 1)
  const subject = manyHosts ? `${label} · ${lookOf(hostId).name || hostId}` : label
  const busy = useMaxMembersStore((s) => s.inflight[teamKey(hostId, team.id)] !== undefined)
  const max = maxMembersMax(useUnattendedStore((s) => s.byHost[hostId]?.maxMembersV2Support === 'yes')) // 9 against team.max_members.v2, else 8
  const text = labelText ?? t('unattended.cap.label')
  const value = team.max_members as number
  const inUse = team.in_use as number
  const write = (next: number) => { void setMaxMembers({ hostId, teamId: team.id, label }, next) }
  // why − is off: the daemon will not take the cap below the members in use (409 max_below_in_use), nor below 1
  const floor = Math.max(MAX_MEMBERS_MIN, inUse)
  const minusReason = value <= inUse ? t('unattended.cap.minus_in_use', { n: String(inUse) }) : t('unattended.cap.minus_min', { n: String(MAX_MEMBERS_MIN) })
  return (
    <span className="inline-flex items-center gap-1" data-testid="cap-stepper" title={t('unattended.cap.in_use', { n: String(inUse) })}>
      <span className={labelClass}>{text}</span>
      <StepButton sign="−" label={t('unattended.cap.step_minus', { field: text, name: subject })} disabled={busy || value <= floor} reason={busy ? undefined : minusReason} onClick={() => write(value - 1)} />
      <NumberField
        testId="cap-value" ariaLabel={t('unattended.cap.value_name', { field: text, name: subject })} value={value} disabled={busy}
        validate={(n) => (n < MAX_MEMBERS_MIN || n > max
          ? t('unattended.field.range', { min: String(MAX_MEMBERS_MIN), max: String(max) })
          : n < inUse ? t('unattended.cap.below', { n: String(inUse) }) : null)}
        onCommit={write}
      />
      <StepButton sign="+" label={t('unattended.cap.step_plus', { field: text, name: subject })} disabled={busy || value >= max} reason={busy ? undefined : t('unattended.cap.plus_max', { n: String(max) })} onClick={() => write(value + 1)} />
    </span>
  )
}
