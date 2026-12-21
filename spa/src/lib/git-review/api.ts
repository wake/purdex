// spa/src/lib/git-review/api.ts — the git change review's REST call (spec §3.2). Pinned to the pane's host, errors as the conversation API's.
import { pinnedHostFetch } from '../host-api'
import { readJson } from '../conversations/api'

export type GitScope = 'uncommitted' | 'base'
export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

export interface GitFile {
  path: string
  old_path?: string
  status: GitFileStatus
  /** null: not counted (binary, too large, not a plain file). */
  added: number | null
  removed: number | null
  binary?: boolean
}

export interface GitStatus {
  root: string
  /** '' when HEAD is detached. */
  branch: string
  scope: GitScope
  rev: string
  /** The base branch's name; absent when the repo has none. */
  base?: string
  files: GitFile[]
  truncated: boolean
}

// The provider is fixed to claude, as `conversations/api.ts` is.
export function fetchGitStatus(hostId: string, sessionId: string, scope: GitScope, signal?: AbortSignal): Promise<GitStatus> {
  return pinnedHostFetch(hostId, `/api/conversations/claude/${encodeURIComponent(sessionId)}/git/status?scope=${scope}`, { signal }).then((r) => readJson<GitStatus>(r))
}
