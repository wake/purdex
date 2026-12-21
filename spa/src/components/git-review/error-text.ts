const KNOWN = new Set(['not_a_repo', 'session_not_live', 'no_base', 'busy', 'git_timeout', 'git_unavailable', 'owner_lookup_failed', 'git_failed', 'root_changed', 'stale_rev', 'provider_unsupported', 'bad_session_id', 'bad_scope', 'offline'])

/** The i18n key of one sentence for an error code; one nobody knows gets the generic one. */
export const errorKey = (code: string): string => `changes.error.${KNOWN.has(code) ? code : 'unknown'}`
