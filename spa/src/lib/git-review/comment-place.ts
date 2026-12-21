// spa/src/lib/git-review/comment-place.ts — where a saved comment shows in the file as it is now (spec §5.2). Display only: nothing is rewritten.
import type { ReviewComment } from '../../stores/useReviewCommentsStore'

/** The original line if it still holds the text, else the nearest line that does (the earlier one on a tie), else `lost`. */
export function placeComments(comments: ReviewComment[], modified: string): { at: Map<number, ReviewComment[]>; lost: ReviewComment[] } {
  const lines = modified.split(/\r?\n/)
  const at = new Map<number, ReviewComment[]>()
  const lost: ReviewComment[] = []
  for (const cm of comments) {
    const line = find(cm, lines)
    if (line === 0) { lost.push(cm); continue }
    const list = at.get(line)
    if (list) list.push(cm)
    else at.set(line, [cm])
  }
  return { at, lost }
}

/** 1-based, 0 = not found. */
function find(cm: ReviewComment, lines: string[]): number {
  const here = lines[cm.line - 1]
  // blank lines are everywhere: only the original number counts
  if (cm.lineText.trim() === '') return here !== undefined && here.trim() === '' ? cm.line : 0
  if (here === cm.lineText) return cm.line
  let best = 0
  for (let i = 1; i <= lines.length; i++) {
    if (lines[i - 1] === cm.lineText && (best === 0 || Math.abs(i - cm.line) < Math.abs(best - cm.line))) best = i
  }
  return best
}
