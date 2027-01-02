// #4635: every submit and take-back names the conversation, unless the daemon is KNOWN not to declare `sessions.named_owner.v1`: then the bodies
// are byte for byte what they were.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { recallTyped, typedSendPort } from './send'
import { terminalAdapter } from './terminal-adapter'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useHostStore } from '../../stores/useHostStore'
import en from '../../locales/en.json'
import zhTW from '../../locales/zh-TW.json'

const fetchMock = vi.hoisted(() => vi.fn())
const infoMock = vi.hoisted(() => vi.fn())
vi.mock('../host-api', () => ({ pinnedHostFetch: fetchMock, agentUploadToPath: vi.fn(), fetchInfo: infoMock }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555', CAP = 'sessions.named_owner.v1'
const T = { code: 'dev001', instance: 'g1' }
const caps = (list?: string[]) => useNexHostStore.setState({ byHost: list ? { [H]: { daemonCapabilities: list } } : {} } as never)
const bodies = () => fetchMock.mock.calls.map((c) => c[2].body as string)
const port = () => typedSendPort(H, SID, () => T)
const adapter = () => terminalAdapter(H, SID, 'dev001', () => T)

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ outcome: 'handed', text: 'a' }))))
})
afterEach(() => { caps() })

describe('a daemon that declares it', () => {
  beforeEach(() => caps(['sessions.submit_reset.v1', CAP]))

  it('a plain submit names the conversation, and so does a pinned port', async () => {
    await port().submit('a', 'c1')
    await port().pin!().submit('a', 'c2')
    expect(bodies().map((b) => JSON.parse(b).expected_session_id)).toEqual([SID, SID])
  })

  it('a take-back through the terminal adapter names that adapter\'s conversation', async () => {
    await adapter().takeBack!()
    expect(JSON.parse(bodies()[0]).expected_session_id).toBe(SID)
  })

  it('the retry of a take-back sends the same body', async () => {
    fetchMock.mockImplementationOnce(() => { caps([]); return Promise.reject(new TypeError('offline')) })
    await recallTyped(H, T, 'c1', SID)
    expect(bodies()).toHaveLength(2)
    expect(JSON.parse(bodies()[0]).expected_session_id).toBe(SID)
    expect(bodies()[1]).toBe(bodies()[0])
  })
})

describe.each([
  ['has no record at all', () => caps()],
  ['has a record with no capabilities read', () => useNexHostStore.setState({ byHost: { [H]: { phase: 'unavailable' } } } as never)],
])('a host that %s (unknown)', (_, setUp) => {
  beforeEach(setUp)

  it('names the conversation: a plain submit, a pinned port and a take-back', async () => {
    await port().submit('a', 'c1')
    await port().pin!().submit('a', 'c2')
    await adapter().takeBack!()
    expect(bodies().map((b) => JSON.parse(b).expected_session_id)).toEqual([SID, SID, SID])
  })
})

it('a later /api/info that fails does not make the next send unnamed (the real store)', async () => {
  useHostStore.setState({ hosts: { [H]: { id: H, name: H, ip: '1.2.3.4', port: 7860, token: 't', order: 0 } }, hostOrder: [H], runtime: { [H]: { status: 'connected' } } } as never)
  infoMock.mockResolvedValueOnce(new Response(JSON.stringify({ capabilities: [CAP] }))).mockRejectedValue(new TypeError('offline'))
  await useNexHostStore.getState().ensure(H)
  expect(useNexHostStore.getState().byHost[H].daemonCapabilities).toEqual([CAP])
  await useNexHostStore.getState().invalidate(H)
  expect(infoMock).toHaveBeenCalledTimes(2)
  expect(useNexHostStore.getState().byHost[H].daemonCapabilities).toBeUndefined()
  await port().submit('a', 'c1')
  expect(JSON.parse(bodies()[0]).expected_session_id).toBe(SID)
})

describe.each([['declares other capabilities only', ['sessions.submit_reset.v1']], ['declares no capability', []]])('a daemon that %s', (_, list) => {
  beforeEach(() => caps(list))
  const plain = JSON.stringify({ text: 'a', client_msg_id: 'c1', expected_tmux_instance: 'g1' })

  it('the submit and the take-back bodies are what they were', async () => {
    await port().submit('a', 'c1')
    await recallTyped(H, T, 'c1', SID)
    await adapter().takeBack!()
    expect(bodies()[0]).toBe(plain)
    expect(bodies()[1]).toBe(JSON.stringify({ client_msg_id: 'c1', expected_tmux_instance: 'g1' }))
    expect(JSON.parse(bodies()[2])).not.toHaveProperty('expected_session_id')
  })

  it('sameSession and reset still name it', async () => {
    await port().submit('a', 'c1', { sameSession: true })
    await port().submit('a', 'c2', { reset: {} })
    expect(bodies().map((b) => JSON.parse(b).expected_session_id)).toEqual([SID, SID])
  })
})

it('a capability that arrives after the port was made is read at the next submit', async () => {
  caps([])
  const p = port(), pinned = p.pin!()
  await p.submit('a', 'c1')
  caps([CAP])
  await p.submit('a', 'c2')
  await pinned.submit('a', 'c3')
  expect(bodies().map((b) => JSON.parse(b).expected_session_id)).toEqual([undefined, SID, SID])
})

it('the two new sentences, in both locales', () => {
  expect([zhTW['deck.send.refused.not_in_front' as keyof typeof zhTW], zhTW['deck.recall.owner_changed' as keyof typeof zhTW]])
    .toEqual(['沒有送出：這個對話在終端機裡不在前景（可能被暫停）', '沒有拉回：終端機目前是另一個對話'])
  expect([en['deck.send.refused.not_in_front' as keyof typeof en], en['deck.recall.owner_changed' as keyof typeof en]])
    .toEqual(['Not sent: this conversation is not in the terminal\'s foreground (it may be suspended)', 'Not taken back: the terminal is on another conversation now'])
})
