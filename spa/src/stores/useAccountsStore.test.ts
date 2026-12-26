import { describe, it, expect, vi, beforeEach } from 'vitest'

const listAccounts = vi.fn()
vi.mock('../lib/accounts-api', () => ({ listAccounts: (...a: unknown[]) => listAccounts(...a) }))
const { useAccountsStore } = await import('./useAccountsStore')

const acct = { id: 'default', provider: 'claude', logged_in: true, selected: true }
const st = () => useAccountsStore.getState()
beforeEach(() => {
  useAccountsStore.setState({ byHost: {} })
  listAccounts.mockReset().mockResolvedValue({ kind: 'ok', accounts: [acct] })
})

describe('useAccountsStore', () => {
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
