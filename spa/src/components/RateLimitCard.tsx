// spa/src/components/RateLimitCard.tsx — a terminal pane whose agent stopped on its usage limit (accounts phase 7). It offers to start
// the same conversation again on another account of that provider; nothing is switched, resumed or scheduled by itself.
// No state worth keeping across tabs: `restartOnAccount` is a module-level flow and the report lives in the rebuild store.
import { useEffect, useState } from 'react'
import { useAgentStore } from '../stores/useAgentStore'
import { useAccountsStore } from '../stores/useAccountsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { usePaneOperation } from '../stores/useRebuildStore'
import { useI18nStore } from '../stores/useI18nStore'
import { useNowEvery } from '../hooks/useNowEvery'
import { useShownQuota } from '../hooks/useShownQuota'
import { conversationAccount } from '../lib/accounts-api'
import { compositeKey } from '../lib/composite-key'
import { restartOnAccount } from '../lib/rebuild/restart-on-account'
import { tightest } from '../lib/quota/quota'
import { resolveResumeCommand } from '../lib/rebuild/composer'
import { resumeLookupFor } from '../lib/resume-templates'
import type { PaneRebuildRecord } from '../types/tab'
import { formatResetsIn } from '../lib/usage-display'
import { ArrowsClockwise } from '@phosphor-icons/react'

const PROVIDER_OF: Record<string, string> = { cc: 'claude', codex: 'codex' }
type Current = { provider: string; id: string } | null | 'failed'

export function RateLimitCard({ hostId, sessionCode, tmuxInstance, record, tabId, paneId }: { hostId: string; sessionCode: string; tmuxInstance: string; record?: PaneRebuildRecord; tabId: string; paneId: string }) {
  const t = useI18nStore((s) => s.t)
  const key = compositeKey(hostId, sessionCode)
  const event = useAgentStore((s) => s.lastEvents[key])
  const status = useAgentStore((s) => s.statuses[key])
  const hit = (event?.raw_event_name === 'PdxStopFailure' || event?.raw_event_name === 'StopFailure') && event.detail?.error === 'rate_limit' && status === 'error'
  const provider = PROVIDER_OF[event?.agent_type ?? '']
  const caps = useNexHostStore((s) => s.byHost[hostId]?.daemonCapabilities)
  const hasAccounts = caps?.includes('accounts.v1') === true
  const sessionId = record?.agent?.sessionId
  // no conversation to carry on (no id, or no command to resume it): ending this session would only leave a bare shell
  const resumable = !!sessionId && resolveResumeCommand(record, resumeLookupFor(hostId)) !== ''
  const canRestart = hasAccounts && caps?.includes('accounts.session.v1') === true && provider !== undefined && resumable
  const accounts = useAccountsStore((s) => s.byHost[hostId]?.accounts)
  const shown = useShownQuota(hostId, sessionCode)
  const now = useNowEvery()
  const op = usePaneOperation(paneId, { hostId, sessionCode, tmuxInstance }) // only this binding's: an older rebuild of the pane is not this one
  // the answer is kept with the conversation it is about: another conversation's is no answer for this one
  const [asked, setAsked] = useState<{ sid: string; current: Current } | null>(null)
  const current = asked && asked.sid === sessionId ? asked.current : undefined
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hit && hasAccounts) void useAccountsStore.getState().load(hostId)
  }, [hit, hasAccounts, hostId])

  useEffect(() => {
    if (!hit || !canRestart || !sessionId) return
    let live = true
    conversationAccount(hostId, sessionId).then((c) => live && setAsked({ sid: sessionId, current: c }), () => live && setAsked({ sid: sessionId, current: 'failed' }))
    return () => { live = false }
  }, [hit, canRestart, hostId, sessionId])

  if (!hit) return null
  const reading = shown.find((r) => r.provider === provider)
  const resetsAt = reading ? tightest(reading, now)?.view.resetsAtMs : null
  const left = resetsAt == null ? null : formatResetsIn(resetsAt, now)
  // a failed question is no answer: it could offer the very account at its limit
  const others = canRestart && accounts && current !== undefined && current !== 'failed'
    ? accounts.filter((a) => a.provider === provider && a.logged_in && !(current && a.id === current.id && a.provider === current.provider))
    : []
  const running = op?.status === 'running'
  const failed = op?.status === 'done' && Object.values(op.report.steps).some((s) => s.status === 'failed')

  return (
    <div data-testid="rate-limit-card" role="status" className="absolute inset-x-0 top-0 z-20 flex justify-center px-2 pt-2 pointer-events-none">
      <div className="pointer-events-auto flex max-w-full flex-col gap-1 rounded border border-border-subtle bg-surface-secondary px-3 py-2 text-xs text-text-primary shadow">
        <div className="flex items-center gap-3">
          <span>{left ? t('rate_limit.card.title_resets', { left }) : t('rate_limit.card.title')}</span>
          {others.length > 0 && (
            <button
              type="button"
              data-testid="rate-limit-restart"
              disabled={running}
              onClick={() => setOpen((o) => !o)}
              className="flex items-center gap-1 rounded px-2 py-0.5 cursor-pointer hover:bg-surface-hover disabled:opacity-50 disabled:cursor-default"
            >
              <ArrowsClockwise size={14} />
              {t('rate_limit.card.restart')}
            </button>
          )}
        </div>
        {open && others.length > 0 && (
          <ul className="flex flex-col">
            {others.map((a) => (
              <li key={a.id}>
                <button
                  type="button"
                  data-testid="rate-limit-account"
                  disabled={running}
                  onClick={() => { setOpen(false); void restartOnAccount(hostId, tabId, paneId, sessionCode, { provider: a.provider, id: a.id }) }}
                  className="w-full rounded px-2 py-1 text-left cursor-pointer hover:bg-surface-hover disabled:opacity-50 disabled:cursor-default"
                >
                  {a.email ?? t('hosts.accounts.system_default')}
                </button>
              </li>
            ))}
          </ul>
        )}
        {failed && <span data-testid="rate-limit-failed" className="text-status-error">{t('rate_limit.card.failed')}</span>}
      </div>
    </div>
  )
}
