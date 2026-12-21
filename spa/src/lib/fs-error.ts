const CODES = new Set([
  'not_found', 'not_directory', 'permission_denied', 'exists', 'is_directory', 'not_regular',
  'no_space', 'too_large', 'invalid_request', 'io_error', 'changed', 'missing', 'timeout',
])

/** One user-facing sentence for a failed FS call: the daemon's code first, then transport failures, then its own sentence. */
export function fsErrorText(err: unknown, t: (key: string) => string): string {
  const e = err as { fsCode?: unknown; name?: unknown; message?: unknown } | null | undefined
  if (typeof e?.fsCode === 'string' && CODES.has(e.fsCode)) return t(`fs.error.${e.fsCode}`)
  if (e?.name === 'AbortError') return t('fs.error.aborted')
  if (err instanceof TypeError && err.message === 'Failed to fetch') return t('fs.error.network')
  if (typeof e?.message === 'string' && e.message) return e.message
  if (typeof err === 'string' && err) return err
  return t('fs.error.unknown')
}
