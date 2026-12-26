// spa/src/hooks/useShownQuota.ts — the readings a pane shows: the host's, narrowed to the providers worth a segment (moved out of UsageSegments).
import { useMemo } from 'react'
import { peekHostQuotaSessions, useHostQuota } from './useHostQuota'
import { useAgentStore } from '../stores/useAgentStore'
import { byProvider, type QuotaReading } from '../lib/quota/quota'

/** The providers worth a segment, see `byProvider`; Claude's is the account of the terminal session `sessionCode` runs, when known. */
export function useShownQuota(hostId: string, sessionCode?: string | null): QuotaReading[] {
  const readings = useHostQuota(hostId)
  const raw = useAgentStore((s) => (sessionCode ? s.ccStatus[`${hostId}:${sessionCode}`]?.raw : undefined))
  const claudeSession = typeof raw?.session_id === 'string' ? raw.session_id : ''
  // the sessions come with the readings, so a new answer is a new `readings`
  return useMemo(() => byProvider(readings ?? [], peekHostQuotaSessions(hostId)[claudeSession]), [readings, hostId, claudeSession])
}
