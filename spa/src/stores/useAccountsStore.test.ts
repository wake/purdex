import { describe, it, expect, vi, beforeEach } from 'vitest'

const listAccounts = vi.fn()
vi.mock('../lib/accounts-api', () => ({ listAccounts: (...a: unknown[]) => listAccounts(...a) }))
const { useAccountsStore } = await import('./useAccountsStore')
const { useHostStore } = await import('./useHostStore')
const { useNexHostStore } = await import('./useNexHostStore')

const acct = { id: 'default', provider: 'claude', logged_in: true, selected: true }
const st = () => useAccountsStore.getState()
beforeEach(() => {
  useAccountsStore.setState({ byHost: {} })
  listAccounts.mockReset().mockResolvedValue({ kind: 'ok', accounts: [acct] })
  useHostStore.setState({ runtime: { h: { status: 'connected' } } } as never)
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['accounts.v1'] } } } as never)
})

describe('useAccountsStore', () => {
  it('an older answer that comes back last does not overwrite the newer one', async () => {
    const other = { ...acct, id: 'b2', selected: false }
    let first!: (v: unknown) => void
    listAccounts.mockImplementationOnce(() => new Promise((r) => { first = r })).mockResolvedValueOnce({ kind: 'ok', accounts: [acct, other] })
    const one = st().load('h')
    await st().load('h')
    first({ kind: 'ok', accounts: [acct] })
    await one
    expect(st().byHost.h.accounts).toEqual([acct, other])
  })

  it('an answer for a host re-pointed meanwhile is another daemon\'s: dropped', async () => {
    useHostStore.setState({ hosts: { h: { id: 'h', name: 'h', ip: '1.1.1.1', port: 1, order: 0 } } } as never)
    let first!: (v: unknown) => void
    listAccounts.mockImplementationOnce(() => new Promise((r) => { first = r }))
    const one = st().load('h')
    useHostStore.setState({ hosts: { h: { id: 'h', name: 'h', ip: '2.2.2.2', port: 1, order: 0 } } } as never)
    first({ kind: 'ok', accounts: [acct] })
    await one
    expect(st().byHost.h).toBeUndefined()
  })

  it('forgetHost drops the host, its notice included', () => {
    st().noteChanged('h', '{"duplicate_of":"claude/a1"}')
    st().forgetHost('h')
    expect(st().byHost.h).toBeUndefined()
  })

  it('load keeps the list in API order', async () => {
    await st().load('h')
    expect(st().byHost.h.accounts).toEqual([acct])
  })

  it('a failed load keeps the last list', async () => {
    await st().load('h')
    listAccounts.mockResolvedValue({ kind: 'error', status: 500, code: 'list_failed' })
    await st().load('h')
    expect(st().byHost.h.accounts).toEqual([acct])
  })

  it.each(['{}', '{"duplicate_of":"claude/a1"}', 'not json'])('noteChanged(%s) loads again', async (v) => {
    st().noteChanged('h', v)
    await vi.waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['offline', () => useHostStore.setState({ runtime: { h: { status: 'disconnected' } } } as never)],
    ['without accounts.v1', () => useNexHostStore.setState({ byHost: { h: { daemonCapabilities: [] } } } as never)],
  ])('an event while %s is noted but asks for nothing', async (_, cut) => {
    cut()
    st().noteChanged('h', '{"duplicate_of":"claude/a1"}')
    await Promise.resolve()
    expect(listAccounts).not.toHaveBeenCalled()
    expect(st().byHost.h.duplicate).toEqual({ provider: 'claude', id: 'a1' })
  })

  it('remembers duplicate_of, and a later plain change does not clear it', () => {
    st().noteChanged('h', '{"duplicate_of":"claude/a1"}')
    expect(st().byHost.h.duplicate).toEqual({ provider: 'claude', id: 'a1' })
    st().noteChanged('h', '{}')
    st().noteChanged('h', 'junk')
    expect(st().byHost.h.duplicate).toEqual({ provider: 'claude', id: 'a1' })
  })

  it('an operation in the same group clears it, another group does not', () => {
    st().noteChanged('h', '{"duplicate_of":"claude/a1"}')
    st().clearDuplicate('h', 'codex')
    expect(st().byHost.h.duplicate).not.toBeNull()
    st().clearDuplicate('h', 'claude')
    expect(st().byHost.h.duplicate).toBeNull()
  })

  it('ignores a malformed duplicate_of', () => {
    st().noteChanged('h', '{"duplicate_of":"nope"}')
    expect(st().byHost.h?.duplicate ?? null).toBeNull()
  })
})
