// spa/src/lib/quota/text.ts — the words the status bar and the quota list share: provider names, the agent icon a provider is drawn
// by, and what a reading's state says. Pure: the translator is a parameter.
export type T = (key: string, params?: Record<string, string | number>) => string

export const PROVIDER_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grok: 'Grok' }
// A provider's usage is read under the agent type its icon is registered by.
export const PROVIDER_AGENT: Record<string, string> = { claude: 'cc', codex: 'codex' }

const STATE_WORDS = new Set(['login_expired', 'login_unreadable', 'rate_limited'])

/** What is wrong with the last look, or null when nothing is (`ok`, or a key-based login). */
export function stateText(t: T, state: string): string | null {
  if (state === 'ok' || state === 'api_key') return null
  return t(`status.quota.state.${STATE_WORDS.has(state) ? state : 'error'}`)
}
