// spa/src/components/git-review/CommentList.tsx — comments listed outside the editor (spec §5.2): ones the diff cannot place, and ones of a file that
// is not in the list. Each carries the line it was left on and what that line said, since there is no line to put it under.
import { useRef } from 'react'
import type { ReviewComment } from '../../stores/useReviewCommentsStore'
import { CommentCard } from './CommentCard'

export function CommentList({ sid, comments }: { sid: string; comments: ReviewComment[] }) {
  const box = useRef<HTMLDivElement>(null)
  // a card that closes or goes leaves the focus here and not on the page
  const back = () => box.current?.focus()
  return (
    <div ref={box} tabIndex={-1} className="space-y-1 py-1 outline-none">
      {comments.map((c) => (
        <div key={c.id} className="space-y-0.5">
          <div data-testid="comment-line" className="mx-2 flex gap-2 text-xs text-text-muted">
            <span className="shrink-0 tabular-nums">L{c.line}</span>
            <span className="min-w-0 truncate whitespace-pre font-mono">{c.lineText}</span>
          </div>
          <CommentCard sid={sid} comment={c} line={c.line} onDone={back} />
        </div>
      ))}
    </div>
  )
}
