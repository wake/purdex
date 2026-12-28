// spa/src/components/watch/host/ControlSessionSettings.tsx — the 設定 tab's tmux control-connection section: drawn only
// while this host lists its dedicated control-mode session, which the session lists leave out unless switched on here.
import { useI18nStore } from '../../../stores/useI18nStore'
import { useHostStore } from '../../../stores/useHostStore'
import { useSessionStore } from '../../../stores/useSessionStore'
import { useControlSessionPrefsStore } from '../../../stores/useControlSessionPrefsStore'
import { useIsRefShown } from '../../../lib/shown-hosts'
import { focusOrOpenSession } from '../../../lib/open-session-tab'
import { Section } from '../../hosts/form-fields'
import { SettingItem } from '../../settings/SettingItem'
import { ToggleSwitch } from '../../settings/ToggleSwitch'

export function ControlSessionSettings({ hostId }: { hostId: string }) {
  const t = useI18nStore((s) => s.t)
  const session = useSessionStore((s) => s.sessions[hostId]?.find((x) => x.control === true))
  const offline = useHostStore((s) => s.runtime[hostId]?.status !== 'connected' || s.runtime[hostId]?.tmuxState === 'unavailable')
  const hostShown = useIsRefShown(hostId)
  const listed = useControlSessionPrefsStore((s) => s.shownByHost[hostId] ?? false)
  const setShown = useControlSessionPrefsStore((s) => s.setShown)
  if (!session) return null
  return (
    <Section title={t('watch.control.title')}>
      <SettingItem label={session.name}>
        <button type="button" disabled={offline || !hostShown} onClick={() => focusOrOpenSession(hostId, session)}
          className="px-2 py-1 rounded bg-surface-tertiary text-text-secondary text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
          {t('common.open')}
        </button>
      </SettingItem>
      <SettingItem label={t('watch.control.show')}>
        <ToggleSwitch label={t('watch.control.show')} checked={listed} onChange={(v) => setShown(hostId, v)} />
      </SettingItem>
    </Section>
  )
}
