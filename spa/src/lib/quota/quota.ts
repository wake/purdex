// spa/src/lib/quota/quota.ts — what `GET /api/quota` serves (internal/quota/types.go), read defensively, and the rules the status
// bar draws it by. Times (`resets_at`, `at`) are unix MILLISECONDS here (the statusLine's are seconds). Pure: `now` is a parameter.
import { rolledOver, type UsageWindow } from '../usage-display'

export interface QuotaWindow {
  kind: string
  label?: string
  minutes?: number
  percent_used: number
  resets_at?: number
  at?: number
}

export interface QuotaBalance { kind: string; used?: number; limit?: number; remaining?: number; currency?: string; unlimited?: boolean }

export interface QuotaReading {
  provider: string
  account_id: string
  label?: string
  plan?: string
  state: string
  windows: QuotaWindow[]
  balances: QuotaBalance[]
  at?: number
  /** The account the host's new sessions use (5c, `GET /api/quota` of a daemon with accounts); absent on older daemons. */
  selected?: boolean
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function parseWindow(raw: unknown): QuotaWindow | null {
  if (!isObj(raw)) return null
  const pct = num(raw.percent_used)
  if (pct === undefined) return null
  return { kind: str(raw.kind) ?? 'other', label: str(raw.label), minutes: num(raw.minutes), percent_used: pct, resets_at: num(raw.resets_at), at: num(raw.at) }
}

function parseBalance(raw: unknown): QuotaBalance | null {
  if (!isObj(raw) || !str(raw.kind)) return null
  return { kind: raw.kind as string, used: num(raw.used), limit: num(raw.limit), remaining: num(raw.remaining), currency: str(raw.currency), unlimited: raw.unlimited === true }
}

/** The body's `readings`: a reading without provider / account_id is dropped, so is a window without a finite percent_used. */
export function parseReadings(json: unknown): QuotaReading[] {
  const list = isObj(json) && Array.isArray(json.readings) ? json.readings : []
  const out: QuotaReading[] = []
  for (const raw of list) {
    if (!isObj(raw)) continue
    const provider = str(raw.provider)
    const account_id = str(raw.account_id)
    if (!provider || !account_id) continue
    out.push({
      provider, account_id, label: str(raw.label), plan: str(raw.plan), state: str(raw.state) ?? 'ok', at: num(raw.at),
      ...(raw.selected === true ? { selected: true } : {}),
      windows: (Array.isArray(raw.windows) ? raw.windows : []).map(parseWindow).filter((w): w is QuotaWindow => w !== null),
      balances: (Array.isArray(raw.balances) ? raw.balances : []).map(parseBalance).filter((b): b is QuotaBalance => b !== null),
    })
  }
  return out
}

/** The body's `sessions`: Claude session id -> account_id of the sessions seen lately; none from an older daemon. */
export function parseSessions(json: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (isObj(json) && isObj(json.sessions)) for (const [k, v] of Object.entries(json.sessions)) if (k !== '' && str(v)) out[k] = v as string
  return out
}

/** The same key as the daemon's `sameWindow` (internal/quota/merge.go). */
export const windowKey = (w: QuotaWindow): string => `${w.kind}\0${w.label ?? ''}\0${w.minutes ?? 0}`

/** The window as the rings read it: used share and reset time, rolled over to 0% used once the reset has passed. */
export function viewOf(w: QuotaWindow, now: number): UsageWindow {
  return rolledOver({ pct: w.percent_used, resetsAtMs: w.resets_at && w.resets_at > 0 ? w.resets_at : null }, now)!
}

/** The window with the highest used share (after rollover); a tie goes to the later reset. */
export function tightest(r: QuotaReading, now: number): { window: QuotaWindow; view: UsageWindow } | null {
  let best: { window: QuotaWindow; view: UsageWindow } | null = null
  for (const window of r.windows) {
    const view = viewOf(window, now)
    if (!best || view.pct > best.view.pct || (view.pct === best.view.pct && (view.resetsAtMs ?? -1) > (best.view.resetsAtMs ?? -1))) best = { window, view }
  }
  return best
}

const ORDER = ['claude', 'codex', 'gemini', 'grok']
const rank = (p: string) => { const i = ORDER.indexOf(p); return i < 0 ? ORDER.length : i }

/**
 * One reading per provider that has any window: claude, codex, gemini, grok first, the rest alphabetical. When none has (an API key,
 * a login never read), one per provider all the same, so the bar still has a way into the list. The account is chosen first; of a provider's accounts: for
 * claude the one `claudeAccount` names (this session's), else the host's selected one, else the first; for the others the selected
 * one, else the first.
 */
export function byProvider(readings: QuotaReading[], claudeAccount?: string): QuotaReading[] {
  const pick = new Map<string, QuotaReading>()
  const score = (r: QuotaReading) => (r.provider === 'claude' && claudeAccount && r.account_id === claudeAccount ? 2 : r.selected ? 1 : 0)
  for (const r of readings) {
    const cur = pick.get(r.provider)
    if (!cur || score(r) > score(cur)) pick.set(r.provider, r)
  }
  // the account first, then whether it has numbers: another account's windows never stand in for this one's
  const picked = [...pick.values()]
  const windowed = picked.filter((r) => r.windows.length > 0)
  return (windowed.length > 0 ? windowed : picked)
    .sort((a, b) => rank(a.provider) - rank(b.provider) || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0))
}
