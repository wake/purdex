// spa/src/components/hosts/RelaySection.tsx — Hosts › 接力 (lead-team-relay spec §8.8): the three relay prompt
// editors (U21). Same gate and queued CAS saves as the other host config sections. The bodies are one `relay` row
// (with `spawn_resource_check`), so every write is one PUT of the whole object on the one
// queue key, built from the store when its task RUNS: two quick saves serialize instead of racing on the revision.
import { useCallback, useEffect, useState } from 'react'
import type { RelaySwitches } from '../../lib/host-config-api'
import { hostConfigQueueKey, queueHostConfigSave } from '../../lib/host-config-queue'
import { fetchRelayPrompts, RELAY_PROMPT_KINDS, type RelayPromptKind, type RelayPrompts } from '../../lib/relay-prompts-api'
import { beginHostRequest, hostEndpointKey, hostRequestStillCurrent, useHostConfigStore } from '../../stores/useHostConfigStore'
import { useHostStore } from '../../stores/useHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { HostConfigNotice, HostConfigProblemNotice, useHostConfigGate } from './HostConfigNotice'
import { RelayPromptEditor } from './RelayPromptEditor'

const PROMPT_FIELD = { write: 'prompt_write', fix: 'prompt_fix', seed: 'prompt_seed' } as const satisfies Record<RelayPromptKind, keyof RelaySwitches>

type PromptsState =
  | { status: 'loading' }
  | { status: 'ready'; prompts: RelayPrompts }
  | { status: 'unsupported' }
  | { status: 'error'; reason: string }

const LOADING: PromptsState = { status: 'loading' }

export function RelaySection({ hostId }: { hostId: string }) {
  const t = useI18nStore((s) => s.t)
  const { entry, editable, notice } = useHostConfigGate(hostId)
  const online = useHostStore((s) => s.runtime[hostId]?.status === 'connected')
  const endpoint = useHostStore((s) => hostEndpointKey(s.hosts[hostId]))

  // The defaults, fixed parts and variables come from the daemon (one source); the bodies come from the host config
  // row, which a save updates. What is on screen must be the daemon's that the boxes save to — the default decides
  // whether a save sends "" — and a host id is not an endpoint (useHostConfigStore). So the prompts belong to this
  // host at this endpoint while connected: any change of that (another host, a new address, port or token, a
  // reconnect, a read the store invalidated) is a new read, and the previous answer is gone from the first render of
  // it, editors included.
  const [reread, setReread] = useState(0)
  const promptsKey = online && endpoint !== null ? `${hostId}\n${endpoint}\n${reread}` : null
  const [prompts, setPrompts] = useState<{ key: string | null; state: PromptsState }>({ key: promptsKey, state: LOADING })
  if (prompts.key !== promptsKey) setPrompts({ key: promptsKey, state: LOADING })
  const shown = prompts.state

  const known = entry.status === 'ready' || entry.status === 'unsupported'
  const unsupported = known && !entry.relaySupported

  useEffect(() => {
    if (promptsKey === null) return
    const token = beginHostRequest(hostId)
    const abort = new AbortController()
    // An answer lands only for the read that asked (a replaced read is aborted), and only while the store's own
    // token holds: the host is still at the endpoint it was sent to and was not forgotten meanwhile (what
    // host-config-loader does when the endpoint moves or the host goes). One that fails it is dropped and read again.
    const apply = (state: PromptsState) => {
      if (abort.signal.aborted) return
      if (token === null || !hostRequestStillCurrent(hostId, token)) {
        setReread((n) => n + 1)
        return
      }
      setPrompts({ key: promptsKey, state })
    }
    fetchRelayPrompts(hostId, abort.signal).then(
      (r) => apply(r === 'unsupported' ? { status: 'unsupported' } : { status: 'ready', prompts: r }),
      (err: unknown) => apply({ status: 'error', reason: err instanceof Error ? err.message : String(err) }),
    )
    return () => abort.abort()
  }, [hostId, promptsKey])

  // A body save keeps `spawn_resource_check` and the other two bodies: the whole stored row, one field replaced. It rejects
  // on failure, so the editor keeps the draft and shows why (a 409 included).
  const savePrompt = useCallback((kind: RelayPromptKind, value: string) =>
    queueHostConfigSave(hostConfigQueueKey(hostId, 'relay'), async () => {
      const current = useHostConfigStore.getState().byHost[hostId]?.relay
      if (!current) throw new Error(`host config for ${hostId} is not loaded`)
      await useHostConfigStore.getState().saveRelay(hostId, { ...current, [PROMPT_FIELD[kind]]: value })
    }), [hostId])

  const locked = !editable

  return (
    <div className="max-w-3xl" data-testid="relay-section">
      <h2 className="text-lg font-semibold mb-4">{t('hosts.relay')}</h2>
      <HostConfigNotice notice={notice} />
      {/* An unreadable value reads as empty (every body the default); saving any prompt rewrites it (`rewrite` below). */}
      <HostConfigProblemNotice problem={entry.problems.relay} title="hosts.relay" />
      {unsupported ? (
        <p data-testid="relay-unsupported" className="text-xs text-text-muted">{t('hosts.relay.unsupported')}</p>
      ) : (
        <>
          {shown.status === 'unsupported' && (
            <p data-testid="relay-prompts-unsupported" className="mt-6 text-xs text-text-muted">{t('hosts.relay.prompts.unsupported')}</p>
          )}
          {(shown.status === 'ready' || shown.status === 'error') && (
            <div data-testid="relay-prompts" className="mt-8">
              <h3 className="text-base font-semibold mb-1">{t('hosts.relay.prompts.title')}</h3>
              <p className="mb-3 text-xs text-text-muted">{t('hosts.relay.prompts.desc')}</p>
              {shown.status === 'error' ? (
                <p data-testid="relay-prompts-error" className="text-xs text-status-warning-text">
                  {t('hosts.relay.prompts.load_failed', { reason: shown.reason })}
                </p>
              ) : (
                <div className="space-y-3">
                  {RELAY_PROMPT_KINDS.map((kind) => (
                    <RelayPromptEditor key={`${hostId}:${kind}`} hostId={hostId} kind={kind}
                      fixed={shown.prompts.fixed[kind]} defaultBody={shown.prompts.defaults[kind]}
                      stored={entry.relay[PROMPT_FIELD[kind]] ?? ''} variables={shown.prompts.variables} locked={locked} rewrite={entry.problems.relay !== undefined}
                      onSave={(value) => savePrompt(kind, value)} onRestore={() => savePrompt(kind, '')} />
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
