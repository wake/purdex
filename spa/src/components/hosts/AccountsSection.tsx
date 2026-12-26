// spa/src/components/hosts/AccountsSection.tsx — Hosts › 帳號 (spec quota-and-accounts §6/§7): one group per provider, one row per
// account in the order the daemon gives, the selected row marked by its style alone, and "add" as the last row of a group.
// The page asks for nothing unless the host is connected and announces `accounts.v1`.
import { useEffect, useRef, useState } from 'react'
import { Gauge, Plus, Trash } from '@phosphor-icons/react'
import { createAccount, deleteAccount, selectAccount, type Account, type ApiError } from '../../lib/accounts-api'
import { getAgentIcon } from '../../lib/agent-icons'
import { openSessionTab } from '../../lib/open-session-tab'
import { PROVIDER_AGENT, PROVIDER_NAME } from '../../lib/quota/text'
import { hostIdentityNow } from '../../lib/team/quota-host'
import { useAccountsStore } from '../../stores/useAccountsStore'
import { useHostStore } from '../../stores/useHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useSessionStore } from '../../stores/useSessionStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

const PROVIDERS = ['claude', 'codex']
const FAIL: Record<string, string> = { busy: 'hosts.accounts.busy', not_logged_in: 'hosts.accounts.not_logged_in_error' }

export function AccountsSection({ hostId }: { hostId: string }) {
  const t = useI18nStore((s) => s.t)
  const ccVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexVariant = useUISettingsStore((s) => s.codexIconVariant)
  const live = useHostStore((s) => s.runtime[hostId]?.status === 'connected')
  const can = useNexHostStore((s) => s.byHost[hostId]?.daemonCapabilities?.includes('accounts.v1') === true)
  const entry = useAccountsStore((s) => s.byHost[hostId])
  // What the last action in a group or on a row said: keyed `provider` or `provider/id`.
  const [notes, setNotes] = useState<Record<string, string>>({})
  // A group with an action on its way takes no other (the ref guards a second click before the state renders).
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const busyRef = useRef(new Set<string>())
  // Whether this page still shows this host: an answer that comes back after it left opens and says nothing.
  const shown = useRef({ alive: true, hostId })
  useEffect(() => { shown.current = { alive: true, hostId }; return () => { shown.current.alive = false } }, [hostId])
  const note = (key: string, text: string | null) => setNotes((n) => { const { [key]: _gone, ...rest } = n; return text ? { ...rest, [key]: text } : rest })

  const on = live && can
  useEffect(() => { if (on) void useAccountsStore.getState().load(hostId) }, [on, hostId])

  const failText = (e: ApiError) => e.code === 'in_use' ? t('hosts.accounts.in_use', { count: e.sessions ?? 0 }) : t(FAIL[e.code] ?? 'hosts.accounts.failed')

  const begin = (provider: string) => {
    useAccountsStore.getState().clearDuplicate(hostId, provider)
    setNotes((n) => Object.fromEntries(Object.entries(n).filter(([k]) => k.split('/')[0] !== provider)))
  }
  const reload = () => useAccountsStore.getState().load(hostId)
  const mark = (provider: string, on: boolean) => {
    if (on) busyRef.current.add(provider); else busyRef.current.delete(provider)
    setBusy(new Set(busyRef.current))
  }
  const run = async (provider: string, job: (here: () => boolean) => Promise<void>) => {
    if (busyRef.current.has(provider)) return
    begin(provider)
    mark(provider, true)
    const daemon = hostIdentityNow(hostId)
    const here = () => shown.current.alive && shown.current.hostId === hostId && hostIdentityNow(hostId) === daemon
    try { await job(here) } finally { if (shown.current.alive) mark(provider, false) }
  }

  const pick = (a: Account) => run(a.provider, async (here) => {
    const r = await selectAccount(hostId, a.provider, a.id)
    if (!here()) return
    if (r.kind === 'error') note(`${a.provider}/${a.id}`, failText(r))
    void reload()
  })

  const remove = (a: Account) => {
    if (busyRef.current.has(a.provider) || !window.confirm(t('hosts.accounts.delete_confirm'))) return
    return run(a.provider, async (here) => {
      const r = await deleteAccount(hostId, a.provider, a.id)
      if (!here()) return
      if (r.kind === 'error') note(`${a.provider}/${a.id}`, failText(r))
      void reload()
    })
  }

  const add = (provider: string) => run(provider, async (here) => {
    const r = await createAccount(hostId, provider)
    if (!here()) return
    if (r.kind === 'error') { note(provider, failText(r)); return }
    void reload()
    // The list may not have the new session yet; a fetch that failed or wrote nothing (the connection changed) is not found.
    const look = async () => {
      await useSessionStore.getState().fetchHost(hostId).catch(() => {})
      return here() ? useSessionStore.getState().sessions[hostId]?.find((s) => s.code === r.code) : undefined
    }
    const session = (await look()) ?? (here() ? await look() : undefined)
    if (!here()) return
    if (session) openSessionTab(hostId, session)
    else note(provider, t('hosts.accounts.login_tab_missing'))
  })

  const title = <h2 className="text-lg font-semibold">{t('hosts.accounts')}</h2>
  if (!can) return <div className="max-w-2xl space-y-4">{title}<p className="text-sm text-text-muted">{t('hosts.accounts.unsupported')}</p></div>
  if (!live) return <div className="max-w-2xl space-y-4">{title}<p className="text-sm text-text-muted">{t('hosts.accounts.offline')}</p></div>

  const duplicate = entry?.duplicate ?? null
  return (
    <div className="max-w-2xl space-y-4">
      {title}
      {PROVIDERS.map((provider) => {
        const Icon = getAgentIcon(PROVIDER_AGENT[provider] ?? '', { ccVariant, codexVariant }) ?? Gauge
        const list = (entry?.accounts ?? []).filter((a) => a.provider === provider)
        return (
          <section key={provider} data-testid={`accounts-group-${provider}`} className="space-y-2">
            <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary"><Icon size={16} />{PROVIDER_NAME[provider]}</h3>
            {duplicate?.provider === provider && <p className="text-xs text-yellow-400">{t('hosts.accounts.duplicate')}</p>}
            <ul className="space-y-1">
              {list.map((a) => {
                const key = `${provider}/${a.id}`
                const dup = duplicate?.provider === provider && duplicate.id === a.id
                const name = a.email ?? (a.id === 'default' ? t('hosts.accounts.system_default') : null)
                return (
                  <li
                    key={a.id}
                    data-testid={`accounts-row-${provider}-${a.id}`}
                    data-selected={a.selected ? 'true' : undefined}
                    data-duplicate={dup ? 'true' : undefined}
                    className={`group rounded-lg border px-3 py-2 ${a.selected ? 'border-accent bg-accent/10' : 'border-border-default bg-surface-secondary'} ${dup ? 'border-dashed border-accent' : ''}`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <button
                        data-testid={`accounts-pick-${provider}-${a.id}`}
                        disabled={!a.logged_in || busy.has(provider)}
                        onClick={() => void pick(a)}
                        className="min-w-0 flex-1 text-left text-sm disabled:cursor-default enabled:cursor-pointer"
                      >
                        {a.logged_in
                          ? <><span className="text-text-primary">{name}</span>{a.plan && <span className="ml-2 text-xs text-text-muted">{a.plan}</span>}</>
                          : <span className="text-text-muted">{t('hosts.accounts.not_logged_in')}</span>}
                      </button>
                      {a.id !== 'default' && (
                        <button
                          data-testid={`accounts-delete-${provider}-${a.id}`}
                          aria-label={t('hosts.accounts.delete')}
                          title={t('hosts.accounts.delete')}
                          disabled={busy.has(provider)}
                          onClick={() => void remove(a)}
                          className="shrink-0 rounded p-1 text-text-muted opacity-0 hover:text-red-400 group-hover:opacity-100 focus:opacity-100 cursor-pointer"
                        ><Trash size={14} /></button>
                      )}
                    </div>
                    {notes[key] && <p className="mt-1 text-xs text-yellow-400">{notes[key]}</p>}
                  </li>
                )
              })}
              <li>
                <button
                  data-testid={`accounts-add-${provider}`}
                  disabled={busy.has(provider)}
                  onClick={() => void add(provider)}
                  className="flex w-full items-center gap-2 rounded-lg border border-dashed border-border-default px-3 py-2 text-sm text-text-secondary enabled:hover:bg-surface-hover enabled:cursor-pointer disabled:opacity-50"
                ><Plus size={14} />{t('hosts.accounts.add')}</button>
                {notes[provider] && <p className="mt-1 text-xs text-yellow-400">{notes[provider]}</p>}
              </li>
            </ul>
          </section>
        )
      })}
    </div>
  )
}
