// spa/src/lib/nex/worker-draft-prune.ts — drops the reply-box draft of a worker its host's list says has ended (#4143), even when no pane held it.
import { useExecutionListStore } from '../../stores/useExecutionListStore'
import { executionKey, useExecutionStore } from '../../stores/useExecutionStore'
import { forgetWorkerDraft, workerDraftKey, workerDraftKeys } from './worker-draft-memory'
import { workerEndedKind } from './worker-ended'

/** Started once from main.tsx (app lifetime); returns its stop. */
export function startWorkerDraftPrune(): () => void {
  const prune = () => {
    const held = new Set(workerDraftKeys())
    if (held.size === 0) return
    for (const [hostId, cache] of Object.entries(useExecutionListStore.getState().byHost)) {
      if (cache.phase !== 'ready') continue
      for (const row of cache.items) {
        const key = workerDraftKey(hostId, row.id)
        // shortcut: a row missing from the list is not dropped (a just-created worker may not be listed yet); archived ones' drafts wait for the 30-day sweep.
        if (!workerEndedKind(row) || !held.has(key)) continue
        // A pane's live summary that still says running outranks a list snapshot: that pane drops the draft itself once it sees the end.
        const live = useExecutionStore.getState().executions[executionKey(hostId, row.id)]?.summary
        if (live && !workerEndedKind(live)) continue
        forgetWorkerDraft(key)
      }
    }
  }
  prune()
  return useExecutionListStore.subscribe((s, p) => { if (s.byHost !== p.byHost) prune() })
}
