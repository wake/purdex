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

function failureText(note: Extract<LightNote, { kind: 'failed' }>, t: Translate): string {
  if (!KNOWN_REASONS.has(note.reason)) return note.message
  const reason = t(`agent.light.failed.${note.reason}`)
  return note.message ? t('agent.light.failed_with_message', { reason, message: note.message }) : reason
}

/** The words of any light. A note that does not match the status is ignored; a read idle light has none. */
export function lightTitle(status: AgentStatus | undefined, note: LightNote | undefined, isUnread: boolean, t: Translate): string | undefined {
  switch (status) {
    case 'running':
      if (note?.kind !== 'stale') return t('agent.light.running')
      return t('agent.light.stale_for', { n: Math.floor((note.staleMs + Math.max(0, Date.now() - note.receivedAt)) / 60_000) })
    case 'waiting':
      return t('agent.light.waiting')
    case 'error': {
      const reason = note?.kind === 'failed' ? failureText(note, t) : ''
      return reason ? t('agent.light.error_with_reason', { reason }) : t('agent.light.error')
    }
    case 'idle':
      if (note?.kind === 'interrupted') return t('agent.light.interrupted')
      return isUnread ? t('agent.light.done') : undefined
    default:
      return undefined
  }
}

/** Tooltip props of a light. A stale light's minutes keep counting, so they are worked out again when the pointer arrives. */
export function lightProps(title: () => string | undefined) {
  const text = title()
  if (!text) return {}
  return {
    role: 'img', 'aria-label': text, title: text,
    onMouseEnter: (e: { currentTarget: HTMLElement }) => {
      const now = title()!
      e.currentTarget.title = now
      e.currentTarget.setAttribute('aria-label', now)
    },
  }
}
