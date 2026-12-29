import type { AgentStatus, NormalizedEvent } from '../../stores/useAgentStore'
import type { useI18nStore } from '../../stores/useI18nStore'

type Translate = ReturnType<typeof useI18nStore.getState>['t']

/** What a light says beyond its status. `reason` is the raw failure code. */
export type LightNote =
  | { kind: 'interrupted' }
  | { kind: 'failed'; reason: string; message: string }
  | { kind: 'stale'; staleMs: number; receivedAt: number }

/** A running light nothing has been heard from (the daemon's `stale_ms`). */
export function isStale(status: AgentStatus | undefined, event: NormalizedEvent | undefined): boolean {
  return status === 'running' && event?.stale_ms !== undefined
}

// Codes with a translated sentence (`agent.light.failed.<code>`). A Set, so a code like 'constructor' is not "known".
const KNOWN_REASONS = new Set([
  'rate_limit', 'authentication_failed', 'billing_error', 'server_error', 'max_output_tokens', 'invalid_request',
])

/** Returns a new object each call: derive it at render time, never inside a zustand selector. */
export function lightNoteOf(status: AgentStatus | undefined, event: NormalizedEvent | undefined): LightNote | undefined {
  if (status === 'idle' && event?.outcome === 'interrupted') return { kind: 'interrupted' }
  if (status === 'error' && event?.outcome === 'failed') {
    return { kind: 'failed', reason: event.failure?.kind ?? '', message: event.failure?.message ?? '' }
  }
  if (isStale(status, event)) return { kind: 'stale', staleMs: event!.stale_ms!, receivedAt: event!.received_at ?? Date.now() }
  return undefined
}

export function lightNoteTitle(note: LightNote | undefined, t: Translate): string | undefined {
  if (!note) return undefined
  if (note.kind === 'interrupted') return t('agent.light.interrupted')
  if (note.kind === 'stale') {
    return t('agent.light.stale', { n: Math.floor((note.staleMs + Math.max(0, Date.now() - note.receivedAt)) / 60_000) })
  }
  if (!KNOWN_REASONS.has(note.reason)) return note.message || undefined
  const reason = t(`agent.light.failed.${note.reason}`)
  return note.message ? t('agent.light.failed_with_message', { reason, message: note.message }) : reason
}

/** Tooltip props of a stale light: the minutes keep counting, so they are worked out again when the pointer arrives. */
export function staleLightProps(note: LightNote | undefined, t: Translate) {
  const title = lightNoteTitle(note, t)
  return {
    role: 'img', 'aria-label': title, title,
    onMouseEnter: (e: { currentTarget: HTMLElement }) => {
      const now = lightNoteTitle(note, t)!
      e.currentTarget.title = now
      e.currentTarget.setAttribute('aria-label', now)
    },
  }
}
