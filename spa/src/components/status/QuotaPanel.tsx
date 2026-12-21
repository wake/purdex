// spa/src/components/status/QuotaPanel.tsx — the list the status bar's quota button opens: one row per account, tightest first;
// a row opens to every window and balance. Reads every connected host that announces `quota.v1` while it is open (the first
// read asks the provider early) and lets go when it closes. One account read by several hosts is one row (`mergeReadings`),
// each number tagged with the host it came from. The account name (an email) lives only here, never in the bar's tooltips.
import { useEffect, useMemo, useState, type RefObject } from 'react'
import { Gauge } from '@phosphor-icons/react'
import { FloatingPanel } from '../FloatingPanel'
import { Ring, UsageSegment } from './UsageSegment'
import { peekHostQuota, subscribeHostQuota, QUOTA_CAPABILITY } from '../../hooks/useHostQuota'
import { useNowEvery } from '../../hooks/useNowEvery'
import { connectionKey } from '../../lib/host-connection-key'
import { getAgentIcon } from '../../lib/agent-icons'
import { resolveHostColors } from '../../lib/host-color'
import { hostLabel, useHostLook, useHostLookResolver } from '../../lib/host-look'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { mergeReadings, sortAccounts, type MergedAccount } from '../../lib/quota/merge'
import { tightest, viewOf, type QuotaBalance } from '../../lib/quota/quota'
import { PROVIDER_AGENT, PROVIDER_NAME, quotaWindowTitle, stateText, type T } from '../../lib/quota/text'
import { formatResetsIn, remainingPct } from '../../lib/usage-display'
import { useHostStore } from '../../stores/useHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

/** Connected hosts whose daemon announces `quota.v1`, in the host order. */
function useQuotaHosts(): string[] {
  const connected = useHostStore((s) => s.hostOrder.filter((id) => s.runtime[id]?.status === 'connected').join('\n'))
  const capable = useNexHostStore((s) => Object.keys(s.byHost).filter((id) => s.byHost[id]?.daemonCapabilities?.includes(QUOTA_CAPABILITY)).join('\n'))
  return useMemo(() => {
    const can = new Set(capable.split('\n'))
    return connected.split('\n').filter((id) => id !== '' && can.has(id))
  }, [connected, capable])
}

function HostDot({ hostId }: { hostId: string }) {
  const look = useHostLook(hostId)
  const name = hostLabel(hostId, look)
  const color = resolveHostColors(look, 'console')?.main
  return <span role="img" aria-label={name} title={name} data-testid="quota-host-dot" className={`size-2 shrink-0 rounded-full ${color ? '' : 'bg-text-muted'}`} style={color ? { background: color } : undefined} />
}

function useHostName() {
  const lookOf = useHostLookResolver()
  return (id: string) => hostLabel(id, lookOf(id))
}

function balanceText(t: T, b: QuotaBalance): string {
  if (b.unlimited) return t('status.quota.unlimited')
  const num = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 })
  const said = b.used === undefined ? b.remaining : b.used
  if (said === undefined) return '—'
  const of = b.used !== undefined && b.limit !== undefined ? ` / ${num(b.limit)}` : ''
  return [num(said) + of, b.currency].filter(Boolean).join(' ')
}

function AccountRow({ account, now }: { account: MergedAccount; now: number }) {
  const t = useI18nStore((s) => s.t)
  const hostName = useHostName()
  const ccVariant = useUISettingsStore((s) => s.ccIconVariant)
  const codexVariant = useUISettingsStore((s) => s.codexIconVariant)
  const [open, setOpen] = useState(false)
  const { reading, hosts } = account
  const multi = hosts.length > 1
  const tight = tightest(reading, now)
  const icon = getAgentIcon(PROVIDER_AGENT[reading.provider] ?? '', { ccVariant, codexVariant }) ?? Gauge
  const providerName = PROVIDER_NAME[reading.provider] ?? reading.provider
  const left = tight?.view.resetsAtMs == null ? null : formatResetsIn(tight.view.resetsAtMs, now)
  const tip = [
    [providerName, reading.plan].filter(Boolean).join(' '),
    ...(tight ? [quotaWindowTitle(t, tight.window, now)] : []),
    ...account.states.flatMap((s) => { const w = stateText(t, reading.provider, s.state); return w ? [multi ? t('status.quota.host_state', { host: hostName(s.hostId), state: w }) : w] : [] }),
    ...account.states.flatMap((s) => (s.at ? [multi ? t('status.quota.host_read_at', { host: hostName(s.hostId), time: formatHandoffTime(s.at, now) }) : t('status.quota.read_at', { time: formatHandoffTime(s.at, now) })] : [])),
  ].join('\n')
  const windows = [...account.windows].sort((a, b) => viewOf(b.item, now).pct - viewOf(a.item, now).pct)
  return (
    <div data-testid="quota-account">
      <button
        type="button"
        aria-expanded={open}
        title={tip}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-xs cursor-pointer hover:bg-surface-hover"
      >
        <UsageSegment testId="quota-row-ring" icon={icon} used={tight?.view.pct ?? null} ring="remaining" number="remaining" title={tip} className="w-16" />
        <span className="min-w-0 flex-1 truncate text-left text-text-primary">{reading.label ?? providerName}</span>
        {multi && tight && <HostDot hostId={account.windows.find((w) => w.item === tight.window)!.hostId} />}
        {left && <span data-testid="quota-row-resets" className="shrink-0 tabular-nums text-text-secondary">{left}</span>}
      </button>
      {open && (
        <div data-testid="quota-account-detail" className="flex flex-col gap-1 py-1 pl-6 pr-1 text-xs">
          {windows.map(({ item, hostId }) => {
            const view = viewOf(item, now)
            const resets = view.resetsAtMs === null ? null : formatResetsIn(view.resetsAtMs, now)
            const name = ['5h', '7d', '30d'].includes(item.kind) ? t(`status.quota.win.${item.kind}`) : (item.label ?? item.kind)
            return (
              <div key={`${item.kind}|${item.label ?? ''}|${item.minutes ?? 0}`} data-testid="quota-window" className="flex items-center gap-2">
                <Ring used={view.pct} mode="remaining" />
                <span className="min-w-0 flex-1 truncate text-text-secondary">{name}</span>
                {multi && <HostDot hostId={hostId} />}
                <span className="tabular-nums text-text-primary">{remainingPct(view.pct)}%</span>
                <span className="w-12 shrink-0 text-right tabular-nums text-text-secondary">{resets}</span>
              </div>
            )
          })}
          {account.balances.map(({ item, hostId }) => (
            <div key={item.kind} data-testid="quota-balance" className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-text-secondary">{t(`status.quota.balance.${item.kind}`)}</span>
              {multi && <HostDot hostId={hostId} />}
              <span className="tabular-nums text-text-primary">{balanceText(t, item)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function QuotaPanel({ anchorRef, onClose }: { anchorRef: RefObject<HTMLElement | null>; onClose: () => void }) {
  const t = useI18nStore((s) => s.t)
  const hosts = useQuotaHosts()
  // A re-pointed host keeps its id: its key is what says there is another daemon to read.
  const keys = useHostStore((s) => hosts.map((id) => s.hosts[id] && connectionKey(s.hosts[id])).join('\n'))
  const now = useNowEvery()
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const offs = hosts.map((id) => subscribeHostQuota(id, () => setVersion((v) => v + 1), { refresh: true }))
    return () => offs.forEach((off) => off())
  }, [hosts, keys])
  const accounts = useMemo(
    () => sortAccounts(mergeReadings(hosts.flatMap((hostId) => (peekHostQuota(hostId) ?? []).map((reading) => ({ hostId, reading })))), now),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` and `keys` are the readings changing
    [hosts, keys, version, now],
  )
  return (
    <FloatingPanel title={t('status.quota.panel_title')} anchorRef={anchorRef} onClose={onClose} placement="above" width={340} testId="quota-panel">
      <div className="flex flex-col gap-0.5">
        {accounts.map((a) => <AccountRow key={a.key} account={a} now={now} />)}
      </div>
    </FloatingPanel>
  )
}
