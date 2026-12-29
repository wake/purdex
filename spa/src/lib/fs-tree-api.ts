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

function treeDaemon(hostId: string): DaemonBackend {
  const state = useHostStore.getState()
  if (!state.hosts[hostId]) throw new Error(`Host ${hostId} is no longer configured`)
  return new DaemonBackend(state.getDaemonBase(hostId), () => state.getAuthHeaders(hostId))
}

/** The root the caller's tree was listed from (`TreeListResult.root`). A session with another one by now answers 409 (`fsCode: 'root_changed'`) and nothing is written. */
interface ExpectedRoot { expectedRoot: string }

/** Create a file or folder at a relative path; resolves to the created path. A 409 (`fsCode: 'exists'`) means the name is taken. */
export async function treeCreate(hostId: string, sessionCode: string, req: { path: string; kind: 'file' | 'dir' } & ExpectedRoot): Promise<string> {
  const res = await treeDaemon(hostId).post('/api/fs/tree/create', { root: { kind: 'session-cwd', sessionCode }, ...req })
  return (await res.json() as { path: string }).path
}

/** Rename without overwriting; a 409 (`fsCode: 'exists'`) means the target is taken. */
export async function treeRename(hostId: string, sessionCode: string, req: { from: string; to: string } & ExpectedRoot): Promise<void> {
  await treeDaemon(hostId).post('/api/fs/tree/rename', { root: { kind: 'session-cwd', sessionCode }, ...req })
}

/** Delete a file or a folder with everything in it. */
export async function treeDelete(hostId: string, sessionCode: string, req: { path: string } & ExpectedRoot): Promise<void> {
  await treeDaemon(hostId).post('/api/fs/tree/delete', { root: { kind: 'session-cwd', sessionCode }, ...req })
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
