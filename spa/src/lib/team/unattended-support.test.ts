// spa/src/lib/team/unattended-support.test.ts — does each host's daemon support 無人值守模式 (unattended spec D-U23-5;
// plan PU-2a): one /api/info per transition to connected (or re-point), `relay.unattended.v1` in its capabilities.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { HostInfo } from '../../stores/useHostStore'

const fetchHostInfo = vi.fn<(hostId: string) => Promise<HostInfo>>()
vi.mock('../host-api', () => ({ fetchHostInfo: (hostId: string) => fetchHostInfo(hostId) }))

import { startUnattendedSupport } from './unattended-support'
import { useHostStore } from '../../stores/useHostStore'
import { useUnattendedStore } from '../../stores/useUnattendedStore'
import { selectDialogueSupport, useDialogueStore } from '../../stores/useDialogueStore'
import { useRelayQuotaStore } from './relay-quota'
import { teamKey, useMaxMembersStore } from './max-members'

const host = (id: string, ip = '100.64.0.2') => ({ id, name: id, ip, port: 7860, token: 't', order: 0 })
const info = (capabilities?: unknown): HostInfo =>
  ({ host_id: 'mini-lab:abc', tmux_instance: '', purdex_version: '', tmux_version: '', os: '', arch: '', ...(capabilities === undefined ? {} : { capabilities }) })
const WITH = info(['conversations.scope.v1', 'relay.unattended.v1'])
const WITHOUT = info(['conversations.scope.v1'])

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const flush = () => new Promise((r) => setTimeout(r, 0))
const support = (id: string) => useUnattendedStore.getState().byHost[id]?.support

let stop: () => void = () => {}

beforeEach(() => {
  useHostStore.getState().reset()
  useUnattendedStore.getState().reset()
  useRelayQuotaStore.getState().reset()
  useMaxMembersStore.getState().reset()
  fetchHostInfo.mockReset()
  fetchHostInfo.mockResolvedValue(WITH)
  useHostStore.setState({ hosts: { h1: host('h1'), h2: host('h2', '100.64.0.4') }, hostOrder: ['h1', 'h2'], runtime: {} })
})
afterEach(() => { stop(); vi.restoreAllMocks() })

describe('startUnattendedSupport', () => {
  it('a cap request still out to a host is forgotten when the host is re-pointed or removed', () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    stop = startUnattendedSupport()
    useMaxMembersStore.getState().begin(teamKey('h1', 't1'), { token: 1, identity: 'x' })
    useMaxMembersStore.getState().begin(teamKey('h2', 't1'), { token: 2, identity: 'y' })
    useHostStore.setState({ hosts: { ...useHostStore.getState().hosts, h1: host('h1', '100.64.0.9') } }) // re-point h1
    expect(Object.keys(useMaxMembersStore.getState().inflight)).toEqual([teamKey('h2', 't1')])
    const { h2: _gone, ...rest } = useHostStore.getState().hosts
    useHostStore.setState({ hosts: rest }) // remove h2
    expect(useMaxMembersStore.getState().inflight).toEqual({})
  })

  it('team.max_members.v1 in the capabilities → the cap stepper is supported; without it, not', async () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' }, h2: { status: 'connected' } } })
    fetchHostInfo.mockImplementation(async (id) => info(id === 'h1' ? ['relay.unattended.v1', 'team.max_members.v1'] : ['relay.unattended.v1']))
    stop = startUnattendedSupport()
    await flush()
    expect(useUnattendedStore.getState().byHost.h1?.maxMembersSupport).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h2?.maxMembersSupport).toBe('no')
  })

  it('team.edit.v1 in the capabilities → the appearance edit is supported; without it, not', async () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' }, h2: { status: 'connected' } } })
    fetchHostInfo.mockImplementation(async (id) => info(id === 'h1' ? ['relay.unattended.v1', 'team.edit.v1'] : ['relay.unattended.v1']))
    stop = startUnattendedSupport()
    await flush()
    expect(useUnattendedStore.getState().byHost.h1?.editSupport).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h2?.editSupport).toBe('no')
  })

  it('dialogue.v1 in the capabilities → the dialogue store marks the host supported; without it, not; a failed probe or a drop of the connection clears it', async () => {
    useDialogueStore.getState().reset()
    useHostStore.setState({ runtime: { h1: { status: 'connected' }, h2: { status: 'connected' } } })
    fetchHostInfo.mockImplementation(async (id) => info(id === 'h1' ? ['relay.unattended.v1', 'dialogue.v1'] : ['relay.unattended.v1']))
    stop = startUnattendedSupport()
    await flush()
    expect(selectDialogueSupport('h1')).toBe(true)
    expect(selectDialogueSupport('h2')).toBe(false)
    useHostStore.getState().setRuntime('h1', { status: 'disconnected' }) // the connection it was learned on is gone
    expect(selectDialogueSupport('h1')).toBe(false)
    fetchHostInfo.mockRejectedValue(new Error('down'))
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    await flush()
    expect(selectDialogueSupport('h1')).toBe(false)
  })

  it('a removed or re-pointed host\'s dialogue cache is forgotten', () => {
    useDialogueStore.getState().reset()
    useDialogueStore.getState().setSupport('h1', true)
    useDialogueStore.getState().setSupport('h2', true)
    stop = startUnattendedSupport()
    useHostStore.setState({ hosts: { ...useHostStore.getState().hosts, h1: host('h1', '100.64.0.9') } }) // re-point h1
    expect(selectDialogueSupport('h1')).toBe(false)
    const { h2: _gone, ...rest } = useHostStore.getState().hosts
    useHostStore.setState({ hosts: rest }) // remove h2
    expect(selectDialogueSupport('h2')).toBe(false)
  })

  it('conversations.stages.v1 in the capabilities → the Deck\'s send queue reads stages; without it, not', async () => {
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    stop = startUnattendedSupport()
    fetchHostInfo.mockResolvedValue(info(['conversations.stages.v1']))
    useHostStore.getState().setRuntime('h2', { status: 'connected' })
    await flush()
    expect(useUnattendedStore.getState().byHost.h2?.stagesSupport).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h1?.stagesSupport).toBe('no')
  })

  it('team.max_members.v2 in the capabilities → the cap may go to 9; without it, 8', async () => {
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    stop = startUnattendedSupport()
    fetchHostInfo.mockResolvedValue(info(['team.max_members.v1', 'team.max_members.v2']))
    useHostStore.getState().setRuntime('h2', { status: 'connected' })
    await flush()
    expect(useUnattendedStore.getState().byHost.h2?.maxMembersV2Support).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h1?.maxMembersV2Support).toBe('no')
  })

  it('notify.group_labels.v1 in the capabilities → the app writes its group names to that host; without it, not', async () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' }, h2: { status: 'connected' } } })
    fetchHostInfo.mockImplementation(async (id) => info(id === 'h1' ? ['notify.group_labels.v1'] : []))
    stop = startUnattendedSupport()
    await flush()
    expect(useUnattendedStore.getState().byHost.h1?.notifyGroupLabelsSupport).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h2?.notifyGroupLabelsSupport).toBe('no')
  })

  it('team.person.v1 in the capabilities → the daemon refuses lead / adopt itself under unattended mode; without it, not', async () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' }, h2: { status: 'connected' } } })
    fetchHostInfo.mockImplementation(async (id) => info(id === 'h1' ? ['relay.unattended.v1', 'team.person.v1'] : ['relay.unattended.v1']))
    stop = startUnattendedSupport()
    await flush()
    expect(useUnattendedStore.getState().byHost.h1?.personSupport).toBe('yes')
    expect(useUnattendedStore.getState().byHost.h2?.personSupport).toBe('no')
  })

  it.each([
    [['team.session_roots.v1'], 'yes'],
    [['team.relay_quota.v1'], 'yes'],
    [[], 'no'],
  ])('quotaSupport for capabilities %j is %s (either roots or quota name opens it)', async (caps, want) => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    fetchHostInfo.mockResolvedValue(info(caps))
    stop = startUnattendedSupport()
    await flush()
    expect(useUnattendedStore.getState().byHost.h1?.quotaSupport).toBe(want)
  })

  // #2309: every capability flag follows the connection by the one rule - unknown on a disconnect, unknown from the
  // reconnect until the probe answers, whatever the probe says once it does, and unknown after a failed probe.
  describe.each([
    ['support', 'relay.unattended.v1'],
    ['quotaSupport', 'team.relay_quota.v1'],
    ['maxMembersSupport', 'team.max_members.v1'],
    ['editSupport', 'team.edit.v1'],
    ['personSupport', 'team.person.v1'],
  ] as const)('the %s flag follows the connection', (flag, cap) => {
    const ALL = ['relay.unattended.v1', 'team.relay_quota.v1', 'team.max_members.v1', 'team.edit.v1', 'team.pause.v1', 'relay.unanswered.v1', 'team.person.v1']
    const FULL = info(ALL)
    const WITHOUT_IT = info(ALL.filter((c) => c !== cap))
    const read = () => useUnattendedStore.getState().byHost.h1?.[flag]
    const setStatus = (status: 'connected' | 'disconnected') => useHostStore.setState({ runtime: { h1: { status } } })

    it('a disconnect makes it unknown; a reconnect probes before it is "yes" again', async () => {
      setStatus('connected')
      fetchHostInfo.mockResolvedValue(FULL)
      stop = startUnattendedSupport()
      await flush()
      expect(read()).toBe('yes')
      setStatus('disconnected')
      expect(read()).toBe('unknown')
      const d = deferred<HostInfo>()
      fetchHostInfo.mockReturnValueOnce(d.promise)
      setStatus('connected')
      expect(read()).toBe('unknown') // reconnected, not answered yet: the feature is not offered
      d.resolve(FULL)
      await flush()
      expect(read()).toBe('yes')
    })

    it('an answer still on its way when the host disconnects does not set it', async () => {
      const d = deferred<HostInfo>()
      fetchHostInfo.mockReturnValueOnce(d.promise)
      setStatus('connected')
      stop = startUnattendedSupport()
      setStatus('disconnected')
      d.resolve(FULL)
      await flush()
      expect(read()).not.toBe('yes')
    })

    it('a daemon that dropped the capability reads "no" after the reconnect', async () => {
      setStatus('connected')
      fetchHostInfo.mockResolvedValue(FULL)
      stop = startUnattendedSupport()
      await flush()
      setStatus('disconnected')
      fetchHostInfo.mockResolvedValue(WITHOUT_IT)
      setStatus('connected')
      await flush()
      expect(read()).toBe('no')
    })

    it('a failed probe leaves it unknown, never the old "yes"', async () => {
      setStatus('connected')
      fetchHostInfo.mockResolvedValue(FULL)
      stop = startUnattendedSupport()
      await flush()
      setStatus('disconnected')
      fetchHostInfo.mockRejectedValue(new Error('down'))
      setStatus('connected')
      await flush()
      expect(read()).toBe('unknown')
    })

    it('a removed host takes it with it', async () => {
      setStatus('connected')
      fetchHostInfo.mockResolvedValue(FULL)
      stop = startUnattendedSupport()
      await flush()
      const { h1: _gone, ...rest } = useHostStore.getState().hosts
      useHostStore.setState({ hosts: rest })
      expect(read()).toBeUndefined()
    })
  })

  it('a failed probe does not drop a support a team.unattended frame proved on this connection; the probe-only flags stay unknown', async () => {
    const all = info(['relay.unattended.v1', 'team.relay_quota.v1', 'team.max_members.v1', 'team.edit.v1'])
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    fetchHostInfo.mockResolvedValue(all)
    stop = startUnattendedSupport()
    await flush()
    useHostStore.setState({ runtime: { h1: { status: 'disconnected' } } })
    const d = deferred<HostInfo>()
    fetchHostInfo.mockReturnValueOnce(d.promise)
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    useUnattendedStore.getState().setSupport('h1', 'yes') // the snapshot frame of the new connection (unattended-ws.ts)
    d.reject(new Error('down'))
    await flush()
    const e = useUnattendedStore.getState().byHost.h1
    expect(e?.support).toBe('yes')
    expect([e?.quotaSupport, e?.maxMembersSupport, e?.editSupport]).toEqual(['unknown', 'unknown', 'unknown'])
  })

  it('invalidating an entry with some flags never learned leaves those undefined, and a host without an entry is untouched', () => {
    useUnattendedStore.getState().setSupport('h1', 'yes')
    useUnattendedStore.getState().invalidateSupport('h1')
    expect(useUnattendedStore.getState().byHost.h1).toEqual({ support: 'unknown' })
    const before = useUnattendedStore.getState().byHost
    useUnattendedStore.getState().invalidateSupport('nobody')
    expect(useUnattendedStore.getState().byHost).toBe(before)
  })

  it('a disconnect keeps the switch\'s last state (it is not a capability)', async () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    fetchHostInfo.mockResolvedValue(WITH)
    stop = startUnattendedSupport()
    await flush()
    useUnattendedStore.getState().applyState('h1', { on: true } as never)
    useHostStore.setState({ runtime: { h1: { status: 'disconnected' } } })
    expect(useUnattendedStore.getState().byHost.h1?.state).toEqual({ on: true })
  })

  it('probes the hosts already connected at start', async () => {
    useHostStore.setState({ runtime: { h2: { status: 'connected' } } })
    stop = startUnattendedSupport()
    expect(fetchHostInfo).toHaveBeenCalledTimes(1)
    expect(fetchHostInfo).toHaveBeenCalledWith('h2')
    await flush()
    expect(support('h2')).toBe('yes')
  })

  it('connected → one /api/info; the capability present → yes; no second call without a new transition', async () => {
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    useHostStore.getState().setRuntime('h1', { latency: 3 })
    expect(fetchHostInfo).toHaveBeenCalledTimes(1)
    expect(fetchHostInfo).toHaveBeenCalledWith('h1')
    await flush()
    expect(support('h1')).toBe('yes')
    useHostStore.getState().setRuntime('h1', { latency: 4 })
    await flush()
    expect(fetchHostInfo).toHaveBeenCalledTimes(1)
  })

  it("a read the quota fence starts (a panel reloads on the epoch) still sees the quota support the last connection learned", () => {
    useUnattendedStore.getState().setQuotaSupport('h1', 'yes')
    const seen: Array<string | undefined> = []
    let epoch = useRelayQuotaStore.getState().epochs.h1 ?? 0
    const off = useRelayQuotaStore.subscribe((s) => {
      if ((s.epochs.h1 ?? 0) === epoch) return
      epoch = s.epochs.h1 ?? 0
      seen.push(useUnattendedStore.getState().byHost.h1?.quotaSupport) // what the reader decides its GET bracket from
    })
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    off()
    expect(seen).toEqual(['yes'])
    expect(useUnattendedStore.getState().byHost.h1?.quotaSupport).toBe('unknown') // and is still unknown until the answer
  })

  it('the capability absent → no (a daemon too old for the switch)', async () => {
    fetchHostInfo.mockResolvedValue(WITHOUT)
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    await flush()
    expect(support('h1')).toBe('no')
  })

  it.each([
    ['missing', info()],
    ['an object', info({ 'relay.unattended.v1': true })],
    ['a string', info('relay.unattended.v1')],
  ])('capabilities %s (not an array) → no', async (_what, answer) => {
    fetchHostInfo.mockResolvedValue(answer)
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    await flush()
    expect(support('h1')).toBe('no')
  })

  it('a failed request leaves unknown until the next transition, then asks again', async () => {
    fetchHostInfo.mockRejectedValueOnce(new Error('refused'))
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    await flush()
    expect(support('h1') ?? 'unknown').toBe('unknown')
    useHostStore.getState().setRuntime('h1', { status: 'reconnecting' })
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    expect(fetchHostInfo).toHaveBeenCalledTimes(2)
    await flush()
    expect(support('h1')).toBe('yes')
  })

  it('never probes while not connected', () => {
    stop = startUnattendedSupport()
    useHostStore.getState().setRuntime('h1', { status: 'reconnecting' })
    useHostStore.getState().updateHost('h1', { ip: '10.0.0.1' })
    expect(fetchHostInfo).not.toHaveBeenCalled()
  })

  it('a re-point while connected probes again and drops the stale answer of the old endpoint', async () => {
    const old = deferred<HostInfo>()
    fetchHostInfo.mockReturnValueOnce(old.promise).mockResolvedValueOnce(WITHOUT)
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    stop = startUnattendedSupport()
    useHostStore.getState().updateHost('h1', { ip: '10.0.0.9' })
    expect(fetchHostInfo).toHaveBeenCalledTimes(2)
    await flush()
    expect(support('h1')).toBe('no')
    old.resolve(WITH) // the old daemon's answer arrives late
    await flush()
    expect(support('h1')).toBe('no')
  })

  it('a token change while connected probes again', () => {
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    stop = startUnattendedSupport()
    fetchHostInfo.mockClear()
    useHostStore.getState().updateHost('h1', { token: 'rotated' })
    expect(fetchHostInfo).toHaveBeenCalledTimes(1)
  })

  it("a re-point forgets what the old daemon said: its state and support are not the new one's", () => {
    stop = startUnattendedSupport()
    useUnattendedStore.getState().applyState('h1', { on: true, since: 1, changed_at: 1 })
    useUnattendedStore.getState().setSupport('h1', 'yes')
    useHostStore.getState().updateHost('h1', { port: 7861 })
    expect(useUnattendedStore.getState().byHost.h1).toBeUndefined()
  })

  it('a removed host is forgotten, and its late answer applies nothing', async () => {
    const late = deferred<HostInfo>()
    fetchHostInfo.mockReturnValueOnce(late.promise)
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } })
    stop = startUnattendedSupport()
    useUnattendedStore.getState().applyState('h1', { on: true, since: 1, changed_at: 1 })
    useHostStore.getState().removeHost('h1')
    expect(useUnattendedStore.getState().byHost.h1).toBeUndefined()
    late.resolve(WITH)
    await flush()
    expect(useUnattendedStore.getState().byHost.h1).toBeUndefined()
  })

  it('stop unsubscribes', () => {
    stop = startUnattendedSupport()
    stop()
    useHostStore.getState().setRuntime('h1', { status: 'connected' })
    expect(fetchHostInfo).not.toHaveBeenCalled()
  })

  describe('team.relay_quota.v1 (relay quota, plan RQ-A Task 2)', () => {
    const quotaSupport = (id: string) => useUnattendedStore.getState().byHost[id]?.quotaSupport

    it('listed → yes; the same probe sets the switch\'s support', async () => {
      fetchHostInfo.mockResolvedValue(info(['relay.unattended.v1', 'team.relay_quota.v1']))
      stop = startUnattendedSupport()
      useHostStore.getState().setRuntime('h1', { status: 'connected' })
      await flush()
      expect(quotaSupport('h1')).toBe('yes')
      expect(support('h1')).toBe('yes')
    })

    it('not listed → no (a daemon with the switch but without quotas keeps its switch)', async () => {
      stop = startUnattendedSupport() // WITH has only the unattended capability
      useHostStore.getState().setRuntime('h1', { status: 'connected' })
      await flush()
      expect(quotaSupport('h1')).toBe('no')
      expect(support('h1')).toBe('yes')
    })

    it('a failed probe leaves it unknown', async () => {
      fetchHostInfo.mockRejectedValue(new Error('down'))
      stop = startUnattendedSupport()
      useHostStore.getState().setRuntime('h1', { status: 'connected' })
      await flush()
      expect(quotaSupport('h1')).toBeUndefined()
    })

    it('the last read of a host is forgotten when the host is removed or re-pointed', async () => {
      stop = startUnattendedSupport()
      useRelayQuotaStore.getState().setRead('h1', { ok: true, quotas: [] }, 0)
      useRelayQuotaStore.getState().setRead('h2', { ok: true, quotas: [] }, 0)
      useHostStore.setState({ hosts: { ...useHostStore.getState().hosts, h1: host('h1', '100.64.0.9') } }) // re-point h1
      expect(useRelayQuotaStore.getState().reads.h1).toBeUndefined()
      expect(useRelayQuotaStore.getState().reads.h2).toBeDefined()
      useHostStore.setState({ hosts: { h1: host('h1', '100.64.0.9') }, hostOrder: ['h1'] }) // remove h2
      expect(useRelayQuotaStore.getState().reads).toEqual({})
    })

    it('a removed host is forgotten too, and the late answer of a read begun before is ignored', async () => {
      stop = startUnattendedSupport()
      useRelayQuotaStore.getState().setRead('h2', { ok: true, quotas: [] }, 0)
      useHostStore.setState({ hosts: { h1: host('h1') }, hostOrder: ['h1'] }) // h2 removed
      expect(useRelayQuotaStore.getState().reads).toEqual({})
      useRelayQuotaStore.getState().setRead('h2', { ok: true, quotas: [] }, 0) // begun in the epoch before the removal
      expect(useRelayQuotaStore.getState().reads).toEqual({})
    })

    it('a host removed while its first read is still out (no read held yet) is fenced: the late answer is ignored', async () => {
      stop = startUnattendedSupport()
      expect(useRelayQuotaStore.getState().reads.h2).toBeUndefined() // the first read is out: nothing held for h2
      useHostStore.setState({ hosts: { h1: host('h1') }, hostOrder: ['h1'] }) // h2 removed
      useRelayQuotaStore.getState().setRead('h2', { ok: true, quotas: [] }, 0) // that read's late answer, begun in epoch 0
      expect(useRelayQuotaStore.getState().reads).toEqual({})
    })

    it('a re-point forgets it with the rest of the entry', async () => {
      fetchHostInfo.mockResolvedValue(info(['relay.unattended.v1', 'team.relay_quota.v1']))
      stop = startUnattendedSupport()
      useHostStore.getState().setRuntime('h1', { status: 'connected' })
      await flush()
      expect(quotaSupport('h1')).toBe('yes')
      fetchHostInfo.mockReset()
      fetchHostInfo.mockReturnValue(new Promise(() => {}))
      useHostStore.setState({ hosts: { ...useHostStore.getState().hosts, h1: host('h1', '100.64.0.9') } })
      expect(quotaSupport('h1')).toBeUndefined()
    })
  })
})
