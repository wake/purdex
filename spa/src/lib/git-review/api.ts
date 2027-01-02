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

export type GitFileKind = 'text' | 'binary' | 'too_large' | 'submodule'

export interface GitFileContent {
  path: string
  kind: GitFileKind
  /** Absent unless `kind` is 'text'; an absent side is ''. */
  original?: string
  modified?: string
}

/** What a file request echoes back from the latest status (the daemon refuses anything else with `stale_rev`). */
export interface GitFileRef { scope: GitScope; root: string; rev: string; path: string }

export function fetchGitFile(hostId: string, sessionId: string, ref: GitFileRef, signal?: AbortSignal): Promise<GitFileContent> {
  const q = (['scope', 'root', 'rev', 'path'] as const).map((k) => `${k}=${encodeURIComponent(ref[k])}`).join('&')
  return pinnedHostFetch(hostId, `/api/conversations/claude/${encodeURIComponent(sessionId)}/git/file?${q}`, { signal }).then((r) => readJson<GitFileContent>(r))
}

export interface GitWorktree {
  path: string
  /** '' when detached. */
  branch: string
  current: boolean
  locked: boolean
  /** Uncommitted files; null: not known. */
  changed: number | null
}

export function fetchGitWorktrees(hostId: string, sessionId: string, signal?: AbortSignal): Promise<GitWorktree[]> {
  return pinnedHostFetch(hostId, `/api/conversations/claude/${encodeURIComponent(sessionId)}/git/worktrees`, { signal })
    .then((r) => readJson<{ worktrees: GitWorktree[] }>(r)).then((b) => b.worktrees)
}

export interface GitReviewPR {
  number: number
  url: string
  title: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
}

export interface GitReviewChecks {
  passed: number
  failed: number
  pending: number
  /** `url` is '' when the check has none. */
  failing: Array<{ name: string; url: string }>
}

export interface GitReview {
  provider: string
  /** The branch the daemon looked up, which HEAD may have left since; absent from an older daemon and when HEAD is detached. */
  branch?: string
  /** null: the branch has no pull request (then there is no `checks`). */
  pr: GitReviewPR | null
  checks?: GitReviewChecks
}

export function fetchGitReview(hostId: string, sessionId: string, signal?: AbortSignal): Promise<GitReview> {
  return pinnedHostFetch(hostId, `/api/conversations/claude/${encodeURIComponent(sessionId)}/git/review`, { signal }).then((r) => readJson<GitReview>(r))
}

export interface FeedbackCheck { name: string; url: string; log: string; log_truncated: boolean }
export interface FeedbackComment { author: string; body: string; truncated: boolean }
export interface FeedbackThread { path: string; line: number; outdated: boolean; url: string; comments: FeedbackComment[]; comments_omitted: number }

/** What goes back to the agent: the failed checks and unresolved review threads of the branch's PR. External text: held in memory only. */
export interface GitReviewFeedback {
  provider: string
  pr: { number: number; url: string } | null
  checks: FeedbackCheck[]
  checks_omitted: number
  threads: FeedbackThread[]
  threads_omitted: number
}

export function fetchGitReviewFeedback(hostId: string, sessionId: string, signal?: AbortSignal): Promise<GitReviewFeedback> {
  return pinnedHostFetch(hostId, `/api/conversations/claude/${encodeURIComponent(sessionId)}/git/review/feedback`, { signal }).then((r) => readJson<GitReviewFeedback>(r))
}
