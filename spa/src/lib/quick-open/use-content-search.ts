import { useEffect, useState } from 'react'
import { fsSearchContent } from '../file-open/fs-search'
import { contentMemory, filesCacheKey } from './quick-open-store'

export const CONTENT_DEBOUNCE_MS = 250
export const CONTENT_MIN_CHARS = 2
/** The daemon's default `maxResults` for `mode: "content"`; the request sends none, so reaching it means the cap was hit. */
export const CONTENT_CAP = 200

/**
 * Debounced content search for the quick-open dialog. A new request aborts the previous one; the answer goes into
 * `contentMemory`, so a reopened dialog (same host + session) shows it again without asking.
 */
export function useContentSearch(hostId: string, sessionCode: string, enabled: boolean, query: string, caseSensitive: boolean) {
  const key = filesCacheKey(hostId, sessionCode)
  // The answer is kept with the query it answers; `result` below is only given out while that still matches.
  const [answer, setAnswer] = useState(() => contentMemory.get(key))
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const prev = contentMemory.get(key)
    const answers = prev?.result && prev.query === query && prev.caseSensitive === caseSensitive
    contentMemory.set(key, { query, caseSensitive, result: answers ? prev.result : undefined })
    if (query.length < CONTENT_MIN_CHARS) { setAnswer(undefined); setLoading(false); setError(false); return }
    if (answers && attempt === 0) { setAnswer(prev); return }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      setLoading(true); setError(false)
      fsSearchContent(hostId, sessionCode, query, caseSensitive, ac.signal)
        .then((res) => {
          if (ac.signal.aborted) return
          const next = { query, caseSensitive, result: res }
          contentMemory.set(key, next); setAnswer(next); setLoading(false)
        })
        .catch(() => { if (!ac.signal.aborted) { setError(true); setLoading(false) } })
    }, CONTENT_DEBOUNCE_MS)
    return () => { clearTimeout(timer); ac.abort() }
  }, [enabled, hostId, sessionCode, key, query, caseSensitive, attempt])

  const result = enabled && answer?.query === query && answer.caseSensitive === caseSensitive ? answer.result : undefined

  return { result, loading, error, retry: () => setAttempt((n) => n + 1) }
}
