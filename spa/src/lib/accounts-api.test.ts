import { describe, it, expect, vi, beforeEach } from 'vitest'

const hostFetch = vi.fn()
vi.mock('./host-api', () => ({ hostFetch: (...a: unknown[]) => hostFetch(...a) }))
const { listAccounts, createAccount, selectAccount, deleteAccount, conversationAccount } = await import('./accounts-api')

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
beforeEach(() => hostFetch.mockReset())

describe('accounts-api', () => {
  it('lists with GET /api/accounts', async () => {
    const accounts = [{ id: 'default', provider: 'claude', logged_in: true, selected: true }]
    hostFetch.mockResolvedValue(json(200, { accounts }))
    expect(await listAccounts('h')).toEqual({ kind: 'ok', accounts })
    expect(hostFetch).toHaveBeenCalledWith('h', '/api/accounts')
  })

  it('creates with POST and returns the session code', async () => {
    const account = { id: 'a1', provider: 'codex', logged_in: false, selected: false }
    hostFetch.mockResolvedValue(json(201, { account, session: { code: 'abc' } }))
    expect(await createAccount('h', 'codex')).toEqual({ kind: 'ok', account, code: 'abc' })
    const [, path, init] = hostFetch.mock.calls[0]
    expect(path).toBe('/api/accounts')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ provider: 'codex' })
  })

  it('selects with PUT /api/accounts/selection', async () => {
    hostFetch.mockResolvedValue(new Response(null, { status: 204 }))
    expect(await selectAccount('h', 'claude', 'a1')).toEqual({ kind: 'ok' })
    const [, path, init] = hostFetch.mock.calls[0]
    expect(path).toBe('/api/accounts/selection')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ provider: 'claude', id: 'a1' })
  })

  it('deletes with DELETE on the escaped path', async () => {
    hostFetch.mockResolvedValue(new Response(null, { status: 204 }))
    expect(await deleteAccount('h', 'claude', 'a 1')).toEqual({ kind: 'ok' })
    const [, path, init] = hostFetch.mock.calls[0]
    expect(path).toBe('/api/accounts/claude/a%201')
    expect(init.method).toBe('DELETE')
  })

  it.each([
    [403, 'admin_only'], [500, 'list_failed'], [400, 'default_account'], [404, 'not_found'], [409, 'not_logged_in'],
    [503, 'busy'], [503, 'not_ready'], [500, 'remove_failed'], [500, 'sessions_unreadable'], [500, 'create_failed'],
  ])('classifies %i %s', async (status, code) => {
    hostFetch.mockResolvedValue(json(status, { error: code }))
    expect(await deleteAccount('h', 'claude', 'x')).toEqual({ kind: 'error', status, code })
  })

  it('in_use carries the session count', async () => {
    hostFetch.mockResolvedValue(json(409, { error: 'in_use', sessions: 3 }))
    expect(await deleteAccount('h', 'claude', 'x')).toEqual({ kind: 'error', status: 409, code: 'in_use', sessions: 3 })
  })

  it('a body that is not JSON, or an unknown code, is unknown', async () => {
    hostFetch.mockResolvedValue(new Response('<html>', { status: 502 }))
    expect(await listAccounts('h')).toEqual({ kind: 'error', status: 502, code: 'unknown' })
    hostFetch.mockResolvedValue(json(500, { error: 'weird' }))
    expect(await listAccounts('h')).toEqual({ kind: 'error', status: 500, code: 'unknown' })
  })
})

describe('a request that never got an answer', () => {
  it('is status 0, code unknown, and does not throw', async () => {
    hostFetch.mockImplementationOnce(() => Promise.reject(new TypeError('network')))
    expect(await listAccounts('h1')).toEqual({ kind: 'error', status: 0, code: 'unknown' })
  })
})

describe('a 2xx that is not what the routes give', () => {
  it.each([[{ accounts: [null] }], [{ accounts: [{ id: 'a' }] }]])('list %j is unknown', async (body) => {
    hostFetch.mockResolvedValue(json(200, body))
    expect(await listAccounts('h')).toEqual({ kind: 'error', status: 200, code: 'unknown' })
  })
  it.each([[{ account: { id: 'a', provider: 'claude' }, session: { code: '' } }], [{ account: { id: 'a' }, session: { code: 'abc' } }], [{ session: { code: 'abc' } }]])('create %j is unknown', async (body) => {
    hostFetch.mockResolvedValue(json(201, body))
    expect(await createAccount('h', 'claude')).toEqual({ kind: 'error', status: 201, code: 'unknown' })
  })

  it('asks which account a conversation ran under; no record is null, any other failure throws', async () => {
    hostFetch.mockResolvedValue(json(200, { provider: 'claude', id: 'a1' }))
    expect(await conversationAccount('h', 'S 1')).toEqual({ provider: 'claude', id: 'a1' })
    expect(hostFetch).toHaveBeenCalledWith('h', '/api/accounts/conversation/S%201')
    hostFetch.mockResolvedValue(json(404, { error: 'not_found' }))
    expect(await conversationAccount('h', 'S1')).toBeNull()
    hostFetch.mockResolvedValue(json(500, { error: 'list_failed' }))
    await expect(conversationAccount('h', 'S1')).rejects.toThrow('list_failed')
    hostFetch.mockResolvedValue(json(200, { provider: 1 }))
    await expect(conversationAccount('h', 'S1')).rejects.toThrow()
  })
})
