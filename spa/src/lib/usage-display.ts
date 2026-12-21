// spa/src/lib/usage-display.ts — pure helpers behind the status bar's usage segments: reading Claude Code's
// statusLine payload (context window, 5-hour / weekly rate limits), the colour tone of a percentage, and the
// "resets in 2h13m" phrase. Field names are the real payload's (captured from a live daemon):
//   context_window.used_percentage
//   rate_limits.five_hour.{used_percentage, resets_at}   rate_limits.seven_day.{used_percentage, resets_at}
// `resets_at` is epoch SECONDS. Every field may be absent (rate_limits only appears after the first API response),
// so each is read defensively and a missing one is null, never 0.

export interface UsageWindow {
  /** 0–100. */
  pct: number
  /** Epoch milliseconds, or null when the source gave none. */
  resetsAtMs: number | null
}

/** A window whose reset time has passed has rolled over: 0% used (user 2026-10-12). No reset time = the value as given. */
export function rolledOver(w: UsageWindow | null, now: number): UsageWindow | null {
  return w && w.resetsAtMs !== null && w.resetsAtMs <= now ? { ...w, pct: 0 } : w
}

export interface CcUsage {
  context: number | null
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
}

/**
 * The one source rule for the three usage rings (user 2026-10-12). Nothing is ever dimmed for age.
 *  - context: this session's own statusLine snapshot.
 *  - 5h / 7d: the account-wide limits → the freshest snapshot on the same host that carries that field
 *    (compared by `receivedAt`; each ring looks separately, so a newest snapshot lacking 7d falls back to the next).
 * `null` when there is nothing to draw at all.
 */
export function usageFor(
  hostId: string,
  sessionCode: string,
  ccStatus: Record<string, { receivedAt: number; atTrusted?: boolean; raw: Record<string, unknown> }>,
): CcUsage | null {
  const prefix = `${hostId}:`
  const own = ccStatus[`${hostId}:${sessionCode}`]
  const context = parseCcUsage(own?.raw)?.context ?? null
  // A snapshot whose time is only its local arrival (no daemon `at`) must not beat a trusted one: compare trusted
  // entries first; untrusted ones are only a fallback (among themselves by receivedAt). `atTrusted` unset counts as trusted.
  let fiveHour: UsageWindow | null = null
  let sevenDay: UsageWindow | null = null
  let fhRank = -Infinity
  let sdRank = -Infinity
  const BIG = 1e15
  for (const [key, entry] of Object.entries(ccStatus)) {
    if (!key.startsWith(prefix) || key.slice(prefix.length).includes(':')) continue
    const u = parseCcUsage(entry.raw)
    const rank = entry.receivedAt + (entry.atTrusted === false ? 0 : BIG)
    if (u?.fiveHour && rank > fhRank) { fiveHour = u.fiveHour; fhRank = rank }
    if (u?.sevenDay && rank > sdRank) { sevenDay = u.sevenDay; sdRank = rank }
  }
  return context === null && !fiveHour && !sevenDay ? null : { context, fiveHour, sevenDay }
}

function isPct(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** Epoch seconds (Claude Code) or milliseconds (anything already past 1e11) → milliseconds. */
export function epochToMs(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null
  return v > 1e11 ? v : v * 1000
}

function readWindow(raw: unknown): UsageWindow | null {
  if (typeof raw !== 'object' || raw === null) return null
  const w = raw as Record<string, unknown>
  if (!isPct(w.used_percentage)) return null
  return { pct: w.used_percentage, resetsAtMs: epochToMs(w.resets_at) }
}

export function parseCcUsage(raw: Record<string, unknown> | null | undefined): CcUsage | null {
  if (!raw) return null
  const ctx = (raw.context_window as Record<string, unknown> | undefined)?.used_percentage
  const limits = raw.rate_limits as Record<string, unknown> | undefined
  const usage: CcUsage = {
    context: isPct(ctx) ? ctx : null,
    fiveHour: readWindow(limits?.five_hour),
    sevenDay: readWindow(limits?.seven_day),
  }
  return usage.context === null && !usage.fiveHour && !usage.sevenDay ? null : usage
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

/** The one normalised used share: rounded, clamped to 0-100. Ring, tone, tooltip and remaining all derive from it. */
export function usedPct(used: number): number {
  if (!Number.isFinite(used)) return 0 // NaN / ±Infinity: no usable reading, drawn as 0 rather than a NaN height
  return clamp(Math.round(used), 0, 100)
}

/** Remaining share shown as the number: 100 - used, rounded, clamped to 0-100. */
export function remainingPct(used: number): number {
  return 100 - usedPct(used)
}

export type UsageTone = 'ok' | 'warn' | 'danger'

/** Shifts at 70 and 90 of the USED share (inclusive). */
export function usageTone(pct: number): UsageTone {
  if (pct >= 90) return 'danger'
  if (pct >= 70) return 'warn'
  return 'ok'
}

/** What a ring shows. 'used': bright arc grows counterclockwise from 12 o'clock. 'remaining': bright arc runs clockwise from 12 o'clock (it disappears counterclockwise). Both share one bright/dark boundary angle. */
export type RingMode = 'used' | 'remaining'
export type RingDirection = 'ccw' | 'cw'

export function ringGeometry(used: number, mode: RingMode): { sharePct: number; direction: RingDirection; tone: UsageTone } {
  const u = usedPct(used)
  return {
    sharePct: mode === 'used' ? u : 100 - u,
    direction: mode === 'used' ? 'ccw' : 'cw',
    tone: usageTone(u),
  }
}

/** SVG transform for a ring's arc circle: start at 12 o'clock, and mirror about the vertical axis for counterclockwise. */
export function ringTransform(size: number, direction: RingDirection): string {
  const c = size / 2
  const rot = `rotate(-90 ${c} ${c})`
  return direction === 'ccw' ? `translate(${size} 0) scale(-1 1) ${rot}` : rot
}

/** "2h13m", "45m", "3d4h"; null once the reset has passed (the window already rolled over). */
export function formatResetsIn(resetsAtMs: number, nowMs: number): string | null {
  const mins = Math.floor((resetsAtMs - nowMs) / 60_000)
  if (mins < 0) return null
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h${String(mins % 60).padStart(2, '0')}m`
  return `${Math.floor(hours / 24)}d${hours % 24}h`
}

/** The rest of what a statusLine snapshot says about the session: model, effort, the window's size and the cost so far. Each may be absent: null / undefined, never a guess. */
export interface CcExtras {
  model: string | null
  effort: string | null
  /** The context window's size in tokens. */
  windowTokens: number | undefined
  /** USD so far. */
  cost: number | null
}

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)

export function parseCcExtras(raw: Record<string, unknown> | null | undefined): CcExtras {
  const model = raw?.model
  const m = typeof model === 'object' && model !== null ? (model as Record<string, unknown>) : null
  const effort = raw?.effort
  const e = typeof effort === 'object' && effort !== null ? (effort as Record<string, unknown>) : null
  const size = (raw?.context_window as Record<string, unknown> | undefined)?.context_window_size
  const cost = (raw?.cost as Record<string, unknown> | undefined)?.total_cost_usd
  return {
    model: m ? (nonEmpty(m.display_name) ?? nonEmpty(m.id)) : nonEmpty(model),
    effort: e ? (nonEmpty(e.level) ?? nonEmpty(e.name)) : nonEmpty(effort),
    windowTokens: isPct(size) && size > 0 ? size : undefined,
    cost: isPct(cost) ? cost : null,
  }
}
