// spa/src/lib/accounts-api.ts — the client of a daemon's account routes (`accounts.v1`, admin token only).
// Nothing here throws, and a raw body is never passed on or logged: an error is a status plus a code from the list below.
import { hostFetch } from './host-api'

export interface Account {
  id: string
  provider: string
  email?: string
  plan?: string
  logged_in: boolean
  selected: boolean
}

type Body = { provider?: unknown; id?: unknown; error?: unknown; sessions?: unknown; accounts?: Account[]; account?: Account; session?: { code?: unknown } } | null

export type ApiError = { kind: 'error'; status: number; code: string; sessions?: number }

const CODES = new Set([
  'admin_only', 'list_failed', 'bad_request', 'unknown_provider', 'not_ready', 'create_failed', 'login_session_failed',
  'not_found', 'not_logged_in', 'select_failed', 'default_account', 'in_use', 'busy', 'sessions_unreadable', 'remove_failed',
])

async function call(hostId: string, path: string, init?: RequestInit): Promise<{ ok: true; body: Body } | ApiError> {
  let res: Response
  try {
    res = init ? await hostFetch(hostId, path, init) : await hostFetch(hostId, path)
  } catch {
    return { kind: 'error', status: 0, code: 'unknown' }
  }
  let body: Body = null
  try { body = await res.json() } catch { /* 204, or not JSON */ }
  if (res.ok) return { ok: true, body }
  const raw = typeof body?.error === 'string' ? body.error : ''
  const code = CODES.has(raw) ? raw : 'unknown'
  const err: ApiError = { kind: 'error', status: res.status, code }
  if (code === 'in_use' && typeof body?.sessions === 'number') err.sessions = body.sessions
  return err
}

const isAccount = (a: unknown): a is Account => typeof (a as Account | null)?.id === 'string' && typeof (a as Account).provider === 'string'

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
})

export async function listAccounts(hostId: string): Promise<{ kind: 'ok'; accounts: Account[] } | ApiError> {
  const r = await call(hostId, '/api/accounts')
  if ('kind' in r) return r
  const list = r.body?.accounts
  return Array.isArray(list) && list.every(isAccount) ? { kind: 'ok', accounts: list } : { kind: 'error', status: 200, code: 'unknown' }
}

export async function createAccount(hostId: string, provider: string): Promise<{ kind: 'ok'; account: Account; code: string } | ApiError> {
  const r = await call(hostId, '/api/accounts', send('POST', { provider }))
  if ('kind' in r) return r
  const code = r.body?.session?.code
  const account = r.body?.account
  return typeof code === 'string' && code !== '' && isAccount(account) ? { kind: 'ok', account, code } : { kind: 'error', status: 201, code: 'unknown' }
}

export async function selectAccount(hostId: string, provider: string, id: string): Promise<{ kind: 'ok' } | ApiError> {
  const r = await call(hostId, '/api/accounts/selection', send('PUT', { provider, id }))
  return 'kind' in r ? r : { kind: 'ok' }
}

export async function deleteAccount(hostId: string, provider: string, id: string): Promise<{ kind: 'ok' } | ApiError> {
  const r = await call(hostId, `/api/accounts/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`, send('DELETE'))
  return 'kind' in r ? r : { kind: 'ok' }
}

/** The account a conversation last ran under; null when the daemon has no record. Unlike the rest, a failure throws (the code only, never a body). */
export async function conversationAccount(hostId: string, sessionId: string): Promise<{ provider: string; id: string } | null> {
  const r = await call(hostId, `/api/accounts/conversation/${encodeURIComponent(sessionId)}`)
  if ('kind' in r) {
    if (r.status === 404) return null
    throw new Error(`conversation account: ${r.code}`)
  }
  const { provider, id } = r.body ?? {}
  if (typeof provider !== 'string' || typeof id !== 'string') throw new Error('conversation account: unknown')
  return { provider, id }
}
