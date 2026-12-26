import { useHostStore } from '../../stores/useHostStore'

/**
 * Capability-only search-root references.
 *
 * The daemon resolves the capability into an actual absolute path; client
 * code MUST NOT supply absolute paths directly — the daemon's server-side
 * allowlist (P5 spec §"fs.search root allowlist") rejects `kind:"absolute"`.
 */
export type SearchRootCapability = { kind: 'session-cwd'; sessionCode: string }

export interface SearchMatch {
  path: string
  modTime: string
  sizeBytes: number
  root: string
}

export interface SearchResponse {
  matches: SearchMatch[]
  partial: boolean
  warnings?: string[]
}

export interface SearchLimits {
  maxResults?: number
  maxDepth?: number
  timeoutMs?: number
}

/** Error thrown when daemon's fs.search returns a non-2xx response. */
export class FsSearchError extends Error {
  readonly status: number
  constructor(status: number, statusText: string, body?: string) {
    super(`fs.search failed: ${status} ${statusText}${body ? ` — ${body}` : ''}`)
    this.status = status
    this.name = 'FsSearchError'
  }
}

async function postSearch(hostId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const state = useHostStore.getState()
  const base = state.getDaemonBase(hostId)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...state.getAuthHeaders(hostId),
  }
  // The signal tears down the in-flight request (and the daemon-side walk) when the caller dismisses.
  const res = await fetch(`${base}/api/fs/search`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    let text = ''
    try {
      text = await res.text()
    } catch {
      // ignore — body is best-effort context for the error message
    }
    throw new FsSearchError(res.status, res.statusText, text)
  }
  return res.json()
}

/**
 * Call `POST {hostBaseUrl}/api/fs/search` with capability roots and a basename
 * query. Returns matches sorted by `modTime` desc.
 */
export async function fsSearchByCapability(
  hostId: string,
  basename: string,
  roots: SearchRootCapability[],
  limits?: SearchLimits,
  signal?: AbortSignal,
): Promise<SearchMatch[]> {
  const body: Record<string, unknown> = {
    mode: 'basename',
    query: { basename },
    roots,
  }
  if (limits && Object.keys(limits).length > 0) {
    body.limits = limits
  }
  const json = (await postSearch(hostId, body, signal)) as SearchResponse
  // Sort matches by modTime DESC (newest first). Strings are ISO-8601, so
  // string comparison is sufficient.
  const matches = [...(json.matches ?? [])].sort((a, b) => {
    if (a.modTime === b.modTime) return 0
    return a.modTime < b.modTime ? 1 : -1
  })
  return matches
}

export interface FilesResponse {
  root: string
  /** Relative to `root`, `/`-separated. */
  files: string[]
  /** The list may be incomplete: the cap was hit, or a timeout / unreadable entry cut it short. */
  truncated: boolean
}

/** `mode: "files"` (daemon `fs.search.v2`): every file under the session's cwd. */
export async function fsListFiles(hostId: string, sessionCode: string, signal?: AbortSignal): Promise<FilesResponse> {
  const body = { mode: 'files', roots: [{ kind: 'session-cwd', sessionCode }] }
  const json = (await postSearch(hostId, body, signal)) as Partial<FilesResponse>
  return { root: json.root ?? '', files: json.files ?? [], truncated: json.truncated === true }
}

export interface ContentMatch {
  /** Relative to `root`, `/`-separated. */
  path: string
  /** 1-based. */
  line: number
  /** 1-based, UTF-16. */
  column: number
  preview: string
}

export interface ContentResponse {
  root: string
  matches: ContentMatch[]
  truncated: boolean
}

/** `mode: "content"` (daemon `fs.search.v2`): fixed-string text hits, first hit per line, under the session's cwd. */
export async function fsSearchContent(
  hostId: string,
  sessionCode: string,
  text: string,
  caseSensitive: boolean,
  signal?: AbortSignal,
): Promise<ContentResponse> {
  const body = { mode: 'content', query: { text, caseSensitive }, roots: [{ kind: 'session-cwd', sessionCode }] }
  const json = (await postSearch(hostId, body, signal)) as Partial<ContentResponse>
  return { root: json.root ?? '', matches: json.matches ?? [], truncated: json.truncated === true }
}
