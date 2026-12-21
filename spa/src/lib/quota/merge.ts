// spa/src/lib/quota/merge.ts — the quota list's rule for one account read by several hosts (spec §7). Pure.
// Windows: per `windowKey`, the one with the newest `at` (its reading's when it has none; a tie keeps the first host). Balances and plan: the whole set of the reading with the newest `at`.
// State is NOT merged (the data holds no time of the state change): every host's own state is kept, so one host's healthy
// reading never hides another's expired login.
import { tightest, windowKey, type QuotaBalance, type QuotaReading, type QuotaWindow } from './quota'

export interface HostReading { hostId: string; reading: QuotaReading }
export interface Sourced<T> { item: T; hostId: string }

export interface MergedAccount {
  key: string
  /** Provider, account, label, plan, windows and balances after merging, in `QuotaReading` shape (so `tightest` reads it). */
  reading: QuotaReading
  windows: Sourced<QuotaWindow>[]
  balances: Sourced<QuotaBalance>[]
  /** Hosts that have a reading of this account; two or more means the source of each number is worth showing. */
  hosts: string[]
  states: { hostId: string; state: string; at?: number }[]
}

export function mergeReadings(all: HostReading[]): MergedAccount[] {
  const groups = new Map<string, HostReading[]>()
  for (const hr of all) {
    const key = `${hr.reading.provider}\0${hr.reading.account_id}`
    groups.set(key, [...(groups.get(key) ?? []), hr])
  }
  return [...groups].map(([key, list]) => {
    const newest = list.reduce((a, b) => ((b.reading.at ?? 0) > (a.reading.at ?? 0) ? b : a))
    const byKey = new Map<string, Sourced<QuotaWindow> & { at: number }>()
    for (const { hostId, reading } of list) {
      for (const w of reading.windows) {
        const k = windowKey(w)
        const cur = byKey.get(k)
        const at = w.at ?? reading.at ?? 0
        if (!cur || at > cur.at) byKey.set(k, { item: w, hostId, at })
      }
    }
    const windows = [...byKey.values()]
    const balances = newest.reading.balances.map((item) => ({ item, hostId: newest.hostId }))
    const states = list.map(({ hostId, reading }) => ({ hostId, state: reading.state, at: reading.at }))
    const r0 = newest.reading
    return {
      key, windows, balances, states,
      hosts: [...new Set(list.map((x) => x.hostId))],
      reading: {
        provider: r0.provider, account_id: r0.account_id,
        label: r0.label ?? list.find((x) => x.reading.label)?.reading.label,
        plan: r0.plan, state: states.find((s) => s.state !== 'ok')?.state ?? 'ok',
        windows: windows.map((s) => s.item), balances: balances.map((s) => s.item), at: r0.at,
      },
    }
  })
}

/** Tightest first (highest used share after rollover); accounts with no window last; then by key so the order is stable. */
export function sortAccounts(accounts: MergedAccount[], now: number): MergedAccount[] {
  const pct = (a: MergedAccount) => tightest(a.reading, now)?.view.pct ?? -1
  return [...accounts].sort((a, b) => pct(b) - pct(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
