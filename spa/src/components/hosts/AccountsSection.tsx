// spa/src/components/hosts/AccountsSection.tsx — Hosts › 帳號 (spec quota-and-accounts §6/§7): one group per provider, one row per
// account in the order the daemon gives, the selected row marked by its style alone, and "add" as the last row of a group.
// The page asks for nothing unless the host is connected and announces `accounts.v1`.
import { useCallback, useEffect, useState } from 'react'
import { Gauge, Plus, Trash } from '@phosphor-icons/react'
import { createAccount, deleteAccount, selectAccount, type Account, type ApiError } from '../../lib/accounts-api'
import { getAgentIcon } from '../../lib/agent-icons'
import { openSessionTab } from '../../lib/open-session-tab'
import { PROVIDER_AGENT, PROVIDER_NAME } from '../../lib/quota/text'
import { useAccountsStore } from '../../stores/useAccountsStore'
import { useHostStore } from '../../stores/useHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useSessionStore } from '../../stores/useSessionStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

const PROVIDERS = ['claude', 'codex']

export function AccountsSection({ hostId }: { hostId: string }) {
  const t = useI18nStore((s) => s.t)
  const ccVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexVariant = useUISettingsStore((s) => s.codexIconVariant)
  const live = useHostStore((s) => s.runtime[hostId]?.status === 'connected')
  const can = useNexHostStore((s) => s.byHost[hostId]?.daemonCapabilities?.includes('accounts.v1') === true)
  const entry = useAccountsStore((s) => s.byHost[hostId])
  // What the last action in a group or on a row said: keyed `provider` or `provider/id`.
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [adding, setAdding] = useState<ReadonlySet<string>>(new Set()) // a provider whose add is on its way: one login at a time
  const note = (key: string, text: string | null) => setNotes((n) => { const { [key]: _gone, ...rest } = n; return text ? { ...rest, [key]: text } : rest })

  const on = live && can
  useEffect(() => { if (on) void useAccountsStore.getState().load(hostId) }, [on, hostId])

  const failText = useCallback((e: ApiError) => {
    if (e.code === 'in_use') return t('hosts.accounts.in_use', { count: e.sessions ?? 0 })
    if (e.code === 'busy') return t('hosts.accounts.busy')
    if (e.code === 'not_logged_in') return t('hosts.accounts.not_logged_in_error')
    return t('hosts.accounts.failed')
  }, [t])

  const begin = (provider: string) => {
    useAccountsStore.getState().clearDuplicate(hostId, provider)
    setNotes((n) => Object.fromEntries(Object.entries(n).filter(([k]) => k.split('/')[0] !== provider)))
  }
  const reload = () => useAccountsStore.getState().load(hostId)

  const pick = async (a: Account) => {
    begin(a.provider)
    const r = await selectAccount(hostId, a.provider, a.id)
    if (r.kind === 'error') note(`${a.provider}/${a.id}`, failText(r))
    void reload()
  }

  const remove = async (a: Account) => {
    if (!window.confirm(t('hosts.accounts.delete_confirm'))) return
    begin(a.provider)
    const r = await deleteAccount(hostId, a.provider, a.id)
    if (r.kind === 'error') note(`${a.provider}/${a.id}`, failText(r))
    void reload()
  }

  const add = async (provider: string) => {
    if (adding.has(provider)) return
    begin(provider)
    setAdding((s) => new Set(s).add(provider))
    const r = await createAccount(hostId, provider)
    setAdding((s) => { const n = new Set(s); n.delete(provider); return n })
    if (r.kind === 'error') { note(provider, failText(r)); return }
    void reload()
    const find = () => useSessionStore.getState().sessions[hostId]?.find((s) => s.code === r.code)
    // The list may not have the new session yet; a fetch that wrote nothing (the connection changed) counts as not found.
    let session = (await useSessionStore.getState().fetchHost(hostId), find())
    if (!session) session = (await useSessionStore.getState().fetchHost(hostId), find())
    if (session) openSessionTab(hostId, session)
    else note(provider, t('hosts.accounts.login_tab_missing'))
  }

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
                        disabled={!a.logged_in}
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
                  disabled={adding.has(provider)}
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
