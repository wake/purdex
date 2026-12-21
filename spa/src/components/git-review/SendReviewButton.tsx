// spa/src/components/git-review/SendReviewButton.tsx — "send N" on the control row (spec §5.3). Disabled when the pane has no adapter, the conversation cannot take a
// message, a send of comments is running, or the input's own queue still holds a message (its undo window or its request).
import { useCallback, useSyncExternalStore } from 'react'
import { CircleNotch } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { adapterOf } from '../../lib/conversations/deck-adapter'
import { draftKey } from '../../lib/conversations/draft-memory'
import { hasSendQueue, sendQueueFor } from '../../lib/conversations/send-queue'
import type { Capabilities } from '../../lib/conversations/types'

interface Props { paneKey: string; hostId: string; sessionId: string; capabilities: Capabilities | undefined; count: number; sending: boolean; onSend: () => void }

/** Looks at the queue only when the pane has one: asking for it would make one. */
function useQueueBusy(key: string): boolean {
  const queue = hasSendQueue(key) ? sendQueueFor(key, () => { throw new Error('queue vanished') }) : undefined
  const subscribe = useCallback((fn: () => void) => (queue ? queue.subscribe(fn) : () => {}), [queue])
  return useSyncExternalStore(subscribe, () => queue?.entries().some((e) => e.state === 'undo' || e.state === 'sending') ?? false)
}

export function SendReviewButton({ paneKey, hostId, sessionId, capabilities, count, sending, onSend }: Props) {
  const t = useI18nStore((s) => s.t)
  const key = draftKey(paneKey, hostId, sessionId)
  const queueBusy = useQueueBusy(key)
  if (count === 0 && !sending) return null
  const adapter = adapterOf(key)
  const off = sending || queueBusy || !adapter || !adapter.canSend(capabilities)
  return (
    <button type="button" disabled={off} aria-busy={sending} aria-label={sending ? t('changes.comment.sending') : t('changes.comment.send', { n: count })} onClick={onSend}
      className="flex shrink-0 cursor-pointer items-center rounded px-1.5 py-0.5 text-accent hover:bg-accent-muted disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent">
      {sending ? <CircleNotch size={14} className="animate-spin" /> : t('changes.comment.send', { n: count })}
    </button>
  )
}
