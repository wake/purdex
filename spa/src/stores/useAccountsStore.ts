// spa/src/stores/useAccountsStore.ts — a host's accounts (`accounts.v1`) and the one "this account already exists" notice.
// Memory only, never persisted: it holds emails. The notice lives here and not in the component because the event can arrive
// while the settings page is not mounted, and the daemon has already removed the duplicate, so nothing would show it again.
import { create } from 'zustand'
import { listAccounts, type Account } from '../lib/accounts-api'
import { hostIdentityNow } from '../lib/team/quota-host'

export interface DuplicateOf { provider: string; id: string }
interface HostAccounts { accounts: Account[] | null; duplicate: DuplicateOf | null }

interface AccountsState {
  byHost: Record<string, HostAccounts>
  load: (hostId: string) => Promise<void>
  /** `accounts.changed`: the event's value is JSON, `{}` or `{"duplicate_of":"<provider>/<id>"}`. Always loads again. */
  noteChanged: (hostId: string, value: string) => void
  /** The user did something in this group: the notice is old news. */
  clearDuplicate: (hostId: string, provider: string) => void
  /** The host was removed or re-pointed (`startPeerCacheInvalidation`): what is here is another daemon's. */
  forgetHost: (hostId: string) => void
}

const empty: HostAccounts = { accounts: null, duplicate: null }
const patch = (s: AccountsState, hostId: string, p: Partial<HostAccounts>) => ({ byHost: { ...s.byHost, [hostId]: { ...(s.byHost[hostId] ?? empty), ...p } } })

function parseDuplicate(value: string): DuplicateOf | null {
  try {
    const of = (JSON.parse(value) as { duplicate_of?: unknown } | null)?.duplicate_of
    const i = typeof of === 'string' ? of.indexOf('/') : -1
    return typeof of === 'string' && i > 0 && i < of.length - 1 ? { provider: of.slice(0, i), id: of.slice(i + 1) } : null
  } catch {
    return null
  }
}

// The latest load per host: an earlier one that answers later is older news.
const latest = new Map<string, number>()
let seq = 0

export const useAccountsStore = create<AccountsState>()((set, get) => ({
  byHost: {},
  load: async (hostId) => {
    const mine = ++seq
    latest.set(hostId, mine)
    const daemon = hostIdentityNow(hostId)
    const r = await listAccounts(hostId)
    if (latest.get(hostId) !== mine || hostIdentityNow(hostId) !== daemon) return
    if (r.kind === 'ok') set((s) => patch(s, hostId, { accounts: r.accounts }))
  },
  noteChanged: (hostId, value) => {
    const duplicate = parseDuplicate(value)
    if (duplicate) set((s) => patch(s, hostId, { duplicate }))
    void get().load(hostId)
  },
  clearDuplicate: (hostId, provider) => {
    if (get().byHost[hostId]?.duplicate?.provider === provider) set((s) => patch(s, hostId, { duplicate: null }))
  },
  forgetHost: (hostId) => {
    latest.delete(hostId)
    set((s) => { const { [hostId]: _gone, ...rest } = s.byHost; return { byHost: rest } })
  },
}))
