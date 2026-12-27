// spa/src/lib/team/unattended-support.ts — does each host's daemon support 無人值守模式 (unattended spec D-U23-5:
// "a daemon without the capability … counts as unsupported"; plan PU-2a). One module-level subscription for the
// app's lifetime, started from main.tsx.
//
// Triggers, per host and only while connected: the transition to `connected`, or a change of its endpoint or token.
// Each trigger is one `/api/info`: `capabilities` an array holding `relay.unattended.v1` → 'yes', any other answer →
// 'no'. A failed request leaves every flag unknown (never the last connection's value) until the next trigger; nothing here
// polls. Only the newest request per host may apply (host-daemon-id.ts's generation guard), and a removed host's
// answer never does.
//
// A re-point (endpoint or token) or a removal forgets the host's entry: what the old daemon said — its support and
// its switch — is not the new one's. The new connection's snapshot and this probe fill it again.
import { fetchHostInfo } from '../host-api'
import { hostEndpoint, useHostStore, type HostConfig } from '../../stores/useHostStore'
import { PROBE_ONLY_FLAGS, useUnattendedStore } from '../../stores/useUnattendedStore'
import { quotaHostIds, useRelayQuotaStore } from './relay-quota'
import { useMaxMembersStore } from './max-members'
import { useRootsStore } from './roots'
import { useDialogueStore } from '../../stores/useDialogueStore'
import { DIALOGUE_CAPABILITY } from '../dialogue/types'
import { NOTIFY_GROUP_LABELS_CAPABILITY } from '../notify/types'
import { STAGES_CAPABILITY } from '../conversations/types'
import { COMPACTION_CAPABILITY, TEAM_MAX_MEMBERS_V2_CAPABILITY, PERSON_CAPABILITY, RELAY_QUOTA_CAPABILITY, TEAM_EDIT_CAPABILITY, TEAM_MAX_MEMBERS_CAPABILITY, UNATTENDED_CAPABILITY } from './types'

// The daemon announces the roots name next to the older quota name; either opens the quota rows (and the roots they carry).
const SESSION_ROOTS_CAPABILITY = 'team.session_roots.v1'
const identity = (h: HostConfig): string => `${hostEndpoint(h)}:${h.token ?? ''}`

export function startUnattendedSupport(): () => void {
  let counter = 0
  // Generation of the newest request per host; absent = none may apply.
  const current = new Map<string, number>()

  const probe = (hostId: string) => {
    const generation = ++counter
    current.set(hostId, generation)
    // First, before the flags go unknown: the fence moves the quota epoch, which a panel answers by reading the host at once,
    // and that read opens its GET bracket (so the new rows reach the store) only while the last answer still says quotas.
    useRelayQuotaStore.getState().fence(hostId) // and the quota reads: a read out over the last connection writes nothing
    useUnattendedStore.getState().invalidateSupport(hostId) // what the last connection said is not this one's answer (every flag: #2309)
    useDialogueStore.getState().setSupport(hostId, false)
    fetchHostInfo(hostId).then(
      (info) => {
        if (current.get(hostId) !== generation) return
        const caps: unknown = info?.capabilities
        const listed = Array.isArray(caps) ? caps : []
        useUnattendedStore.getState().setSupport(hostId, listed.includes(UNATTENDED_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setQuotaSupport(hostId, listed.includes(SESSION_ROOTS_CAPABILITY) || listed.includes(RELAY_QUOTA_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setMaxMembersSupport(hostId, listed.includes(TEAM_MAX_MEMBERS_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setEditSupport(hostId, listed.includes(TEAM_EDIT_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setPersonSupport(hostId, listed.includes(PERSON_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setStagesSupport(hostId, listed.includes(STAGES_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setMaxMembersV2Support(hostId, listed.includes(TEAM_MAX_MEMBERS_V2_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setNotifyGroupLabelsSupport(hostId, listed.includes(NOTIFY_GROUP_LABELS_CAPABILITY) ? 'yes' : 'no')
        useUnattendedStore.getState().setCompactionSupport(hostId, listed.includes(COMPACTION_CAPABILITY) ? 'yes' : 'no')
        useDialogueStore.getState().setSupport(hostId, listed.includes(DIALOGUE_CAPABILITY))
      },
      () => { // not retried until the next trigger; the probe's flags stay unknown rather than keeping an old 'yes'
        if (current.get(hostId) === generation) useDialogueStore.getState().setSupport(hostId, false) // the dialogue store keeps its own flag: no answer, no support
        // `support` was made unknown when this probe started; a `team.unattended` frame that proved it since is live
        // evidence from this connection and stays, so only the flags nothing but the probe can answer are dropped again.
        if (current.get(hostId) === generation) useUnattendedStore.getState().invalidateSupport(hostId, PROBE_ONLY_FLAGS)
      },
    )
  }

  const initial = useHostStore.getState()
  for (const [hostId, rt] of Object.entries(initial.runtime)) {
    if (rt?.status === 'connected' && initial.hosts[hostId]) probe(hostId)
  }

  return useHostStore.subscribe((next, prev) => {
    const store = useUnattendedStore.getState()
    for (const hostId of [...current.keys()]) {
      if (!next.hosts[hostId]) current.delete(hostId)
    }
    for (const hostId of Object.keys(store.byHost)) {
      if (!next.hosts[hostId]) store.forgetHost(hostId)
    }
    // Every removed host, not only those with a read held: a first read still out has none yet, and must be fenced too.
    for (const hostId of new Set([...quotaHostIds(useRelayQuotaStore.getState()), ...Object.keys(prev.hosts)])) {
      if (!next.hosts[hostId]) useRelayQuotaStore.getState().forgetHost(hostId) // a removed host's numbers go with it
    }
    for (const hostId of Object.keys(prev.hosts)) {
      if (!next.hosts[hostId]) { useMaxMembersStore.getState().forgetHost(hostId); useRootsStore.getState().forgetHost(hostId); useDialogueStore.getState().forgetHost(hostId) } // and a cap / roots request still out to it, and its recaps
    }
    for (const [hostId, host] of Object.entries(next.hosts)) {
      const before = prev.hosts[hostId]
      const repointed = before !== undefined && identity(before) !== identity(host)
      if (repointed) {
        current.delete(hostId) // an answer still on its way is the old daemon's
        store.forgetHost(hostId)
        useRelayQuotaStore.getState().forgetHost(hostId) // and so is its last read
        useMaxMembersStore.getState().forgetHost(hostId) // and a cap request still out to it
        useRootsStore.getState().forgetHost(hostId)
        useDialogueStore.getState().forgetHost(hostId) // and its recaps and support
      }
      if (next.runtime[hostId]?.status !== 'connected') {
        // The connection the capabilities were learned on is gone: they are unknown until the next probe answers, and an
        // answer still on its way from that connection must not set them.
        if (prev.runtime[hostId]?.status === 'connected') {
          current.delete(hostId)
          store.invalidateSupport(hostId)
          useDialogueStore.getState().setSupport(hostId, false)
          useRelayQuotaStore.getState().fence(hostId) // a quota read out over this connection must not land either
        }
        continue
      }
      if (repointed || !before || prev.runtime[hostId]?.status !== 'connected') probe(hostId)
    }
  })
}
