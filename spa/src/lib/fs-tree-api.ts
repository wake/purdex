import { DaemonBackend } from './fs-backend-daemon'
import { useHostStore } from '../stores/useHostStore'

export interface TreeEntry {
  name: string
  isDir: boolean
  isSymlink: boolean
  size: number
  mtime: number
}

export interface TreeListResult {
  /** Absolute path of the root (the session's cwd). */
  root: string
  entries: TreeEntry[]
  truncated: boolean
}

/** The host's daemon has no `tree/list` route (older than this feature). */
export class TreeUnsupportedError extends Error {
  constructor() {
    super('tree/list is not supported by this daemon')
    this.name = 'TreeUnsupportedError'
  }
}

/** `path` is relative to the session's root; `""` is the root. */
export async function treeList(
  hostId: string,
  sessionCode: string,
  path: string,
  showHidden: boolean,
  signal?: AbortSignal,
): Promise<TreeListResult> {
  const state = useHostStore.getState()
  if (!state.hosts[hostId]) throw new Error(`Host ${hostId} is no longer configured`)
  const daemon = new DaemonBackend(state.getDaemonBase(hostId), () => state.getAuthHeaders(hostId))
  try {
    const res = await daemon.post(
      '/api/fs/tree/list',
      { root: { kind: 'session-cwd', sessionCode }, path, showHidden },
      signal,
    )
    return await res.json() as TreeListResult
  } catch (e) {
    const err = e as { status?: number; fsCode?: string }
    // A 404 the daemon wrote itself carries one of these codes; any other 404 (or a 405) is a missing route.
    if ((err.status === 404 && err.fsCode !== 'not_found' && err.fsCode !== 'session_not_found') || err.status === 405) {
      throw new TreeUnsupportedError()
    }
    throw e
  }
}
