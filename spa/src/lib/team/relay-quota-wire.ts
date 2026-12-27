// spa/src/lib/team/relay-quota-wire.ts — the relay-quota row of the unattended view (daemon `internal/team/wire_quota.go`),
// checked at the trust boundary. An array of rows is accepted whole or rejected whole (no silent partial list), and a value outside 0-99 is a broken
// frame, not a number to clamp.
import type { SessionQuota } from './types'

type Rec = Record<string, unknown>
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNonEmpty = (v: unknown): v is string => isStr(v) && v !== ''
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)
/** A quota value: an integer 0-99 (spec §3.1). */
export const isQuotaValue = (v: unknown): v is number => isInt(v) && v >= 0 && v <= 99
const isRev = (v: unknown): v is number => isInt(v) && v >= 0

function sessionQuotaOf(v: unknown): SessionQuota | null {
  if (!isRecord(v)) return null
  if (!isNonEmpty(v.session_id) || !isNonEmpty(v.root_session_id) || !isStr(v.address)) return null
  if (v.title !== undefined && !isStr(v.title)) return null
  if (typeof v.is_lead !== 'boolean') return null
  if (!isQuotaValue(v.self_left) || !isQuotaValue(v.member_pool_left) || !isRev(v.rev)) return null
  return {
    session_id: v.session_id, root_session_id: v.root_session_id, address: v.address,
    ...(v.title !== undefined ? { title: v.title } : {}),
    is_lead: v.is_lead, self_left: v.self_left, member_pool_left: v.member_pool_left, rev: v.rev,
  }
}

/** The `quotas` array of the unattended view: every row, or `null` (not an array, or any row malformed). `[]` is a successful read of no session. */
export function parseSessionQuotas(v: unknown): SessionQuota[] | null {
  if (!Array.isArray(v)) return null
  const out: SessionQuota[] = []
  for (const r of v) {
    const q = sessionQuotaOf(r)
    if (q === null) return null
    out.push(q)
  }
  return out
}
