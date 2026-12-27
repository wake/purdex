// spa/src/components/team/TeamSettingsBlock.tsx — a team's settings on the team panel (name pool v2 spec §9.5, NA-0 design, U13): a block at the panel's bottom,
// always shown, on the lead's own team only (the panel decides). A top border, then lines at 11.5 px, each there only when the lead's host can serve it
// (team-settings.ts):
//   - 「成員上限」 stepper and 「用了 N」 (Steppers.tsx: the cap, 1–8, or 1–9 against a host with team.max_members.v2);
//   - 「資料夾」 chips (the team's roots, truncated) and a dashed +: the + opens the roots editor (TeamRootsEditor) under them.
// The cap reads what it read in the unattended panel (the roster's `max_members` / `in_use`). Part of a tab-hosted panel: it keeps no state of its own that must survive
// a tab switch — what it shows lives in the stores.
import { useI18nStore } from '../../stores/useI18nStore'
import { useTeamSettingsOffer } from './team-settings'
import { CapStepper } from './Steppers'
import { TeamFoldersLine } from './TeamFoldersLine'

export interface TeamSettingsTarget {
  /** The lead's host. */
  hostId: string
  teamId: string
  /** The name the team panel shows (the team name, else the lead's label): the toasts' name for it. */
  name: string
}

/** The block, or nothing when the host offers nothing to set (the panel then has no bottom block at all). */
export function TeamSettingsBlock({ hostId, teamId, name }: TeamSettingsTarget) {
  const t = useI18nStore((s) => s.t)
  const offer = useTeamSettingsOffer(hostId, teamId)
  const team = offer.team
  if (team === undefined || !(offer.cap || offer.folders)) return null
  return (
    <div data-testid="team-settings-block" className="border-t border-border-subtle px-3 py-2 flex flex-col gap-1.5 text-[11.5px]">
      {offer.cap && (
        <div data-testid="team-settings-cap" className="flex items-center gap-3">
          <CapStepper hostId={hostId} team={team} label={name} labelText={t('team.settings.cap')} labelClass="text-text-secondary" />
          <span data-testid="team-settings-in-use" className="text-text-muted">{t('team.settings.in_use', { n: String(team.in_use) })}</span>
        </div>
      )}
      {offer.folders && <TeamFoldersLine key={`${hostId}\0${team.id}`} hostId={hostId} team={team} />} {/* its open flag and the editor's refusals are local: a switch to another team starts clean */}
    </div>
  )
}
