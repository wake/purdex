// spa/src/lib/quota/text.ts — the words the status bar and the quota list share: provider names, the agent icon a provider is drawn
// by, one window in a sentence, and what a reading's state says. Pure: the translator is a parameter.
import { formatResetsIn, remainingPct, usedPct, type UsageWindow } from '../usage-display'
import { viewOf, type QuotaWindow } from './quota'

export type T = (key: string, params?: Record<string, string | number>) => string

export const PROVIDER_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grok: 'Grok' }
// A provider's usage is read under the agent type its icon is registered by.
export const PROVIDER_AGENT: Record<string, string> = { claude: 'cc', codex: 'codex', gemini: 'gemini', grok: 'grok' }

const WINDOW_KEY: Record<string, string> = { '5h': 'status.usage.five_hour', '7d': 'status.usage.seven_day', '30d': 'status.quota.window_30d' }

export function windowTitle(t: T, nameKey: string, w: UsageWindow, now: number, name = ''): string {
  const parts = [t(nameKey, { left: remainingPct(w.pct), pct: usedPct(w.pct), name })]
  const left = w.resetsAtMs === null ? null : formatResetsIn(w.resetsAtMs, now)
  if (left) parts.push(t('status.usage.resets_in', { time: left }))
  return parts.join(' — ')
}

export const quotaWindowTitle = (t: T, w: QuotaWindow, now: number): string =>
  windowTitle(t, WINDOW_KEY[w.kind] ?? 'status.quota.window_named', viewOf(w, now), now, w.label ?? w.kind)

const STATE_WORDS = new Set(['login_stale', 'login_expired', 'login_unreadable', 'rate_limited', 'error'])

/** What there is to say about the last look, or null: nothing is wrong (`ok`, a key-based login), or a newer daemon sent a state this
 *  App has no words for, which is no reason to call it an error. */
export function stateText(t: T, provider: string, state: string): string | null {
  if (!STATE_WORDS.has(state)) return null
  return t(`status.quota.state.${state}`, { cli: provider === 'claude' ? 'Claude Code' : PROVIDER_NAME[provider] ?? provider })
}
