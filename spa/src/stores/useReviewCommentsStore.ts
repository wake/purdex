// spa/src/stores/useReviewCommentsStore.ts — the inline comments of the git change review and their open drafts (spec §5.1).
// Keyed by conversation id alone: it is a globally unique UUID, while a host id gets rewritten on re-resolve. Device-local.
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { normalizePrompt } from '../lib/conversations/send-plan'
import { purdexStorage, STORAGE_KEYS, syncManager } from '../lib/storage'

export interface ReviewComment {
  id: string
  path: string
  /** The modified side, 1-based. */
  line: number
  /** The line's text when the comment was made: how it is found again after the file moved. */
  lineText: string
  /** The saved text; '' = never saved. */
  body: string
  /** Set = the card is open; Esc goes back to `body`. */
  draft?: string
  sentAt?: number
}

export interface ConversationComments { touchedAt: number; comments: ReviewComment[] }

const KEEP_MS = 30 * 86_400_000

interface ReviewCommentsState {
  byConversation: Record<string, ConversationComments>
  /** Opens a card under the line (reusing the open new one there); returns its id. */
  open: (sid: string, path: string, line: number, lineText: string) => string
  setDraft: (sid: string, id: string, draft: string) => void
  /** A blank draft is a cancel. The text changing clears `sentAt`. */
  save: (sid: string, id: string) => void
  cancel: (sid: string, id: string) => void
  edit: (sid: string, id: string) => void
  remove: (sid: string, id: string) => void
  markSent: (sid: string, ids: string[], at: number) => void
  /** Clears only the marks of that very send. */
  unmarkSent: (sid: string, ids: string[], at: number) => void
}

function validComment(v: unknown): v is ReviewComment {
  const c = v as Partial<ReviewComment> | null
  return !!c && typeof c === 'object' && typeof c.id === 'string' && typeof c.path === 'string' && Number.isFinite(c.line)
    && typeof c.lineText === 'string' && typeof c.body === 'string'
    && (c.draft === undefined || typeof c.draft === 'string') && (c.sentAt === undefined || Number.isFinite(c.sentAt))
}

export const useReviewCommentsStore = create<ReviewCommentsState>()(
  persist(
    (set, get) => {
      /** Read storage again, change one conversation's list, write, in one tick: memory that has not heard of another window's write does not undo it. Two writes in the same instant still can. */
      const mutate = (sid: string, fn: (list: ReviewComment[]) => ReviewComment[]): void => {
        void useReviewCommentsStore.persist.rehydrate() // localStorage: synchronous
        const byConversation = { ...get().byConversation }
        const comments = fn(byConversation[sid]?.comments ?? [])
        if (comments.length === 0) delete byConversation[sid]
        else byConversation[sid] = { touchedAt: Date.now(), comments }
        set({ byConversation })
      }
      const patch = (sid: string, id: string, fn: (c: ReviewComment) => ReviewComment | null) =>
        mutate(sid, (l) => l.flatMap((c) => (c.id === id ? (fn(c) ?? []) : [c])))
      const dropDraft = (c: ReviewComment): ReviewComment => { const { draft: _d, ...rest } = c; return rest }

      return {
        byConversation: {},
        open: (sid, path, line, lineText) => {
          let id = ''
          mutate(sid, (l) => {
            const same = l.find((c) => c.path === path && c.line === line && c.body === '' && c.draft !== undefined)
            if (same) { id = same.id; return l }
            id = crypto.randomUUID()
            return [...l, { id, path, line, lineText, body: '', draft: '' }]
          })
          return id
        },
        setDraft: (sid, id, draft) => patch(sid, id, (c) => (c.draft === undefined ? c : { ...c, draft })),
        save: (sid, id) => patch(sid, id, (c) => {
          if (c.draft === undefined) return c
          const body = normalizePrompt(c.draft)
          if (body === '') return c.body === '' ? null : dropDraft(c)
          const next = dropDraft(c)
          if (body === c.body) return next
          const { sentAt: _s, ...rest } = next
          return { ...rest, body }
        }),
        cancel: (sid, id) => patch(sid, id, (c) => (c.body === '' ? null : dropDraft(c))),
        edit: (sid, id) => patch(sid, id, (c) => ({ ...c, draft: c.body })),
        remove: (sid, id) => patch(sid, id, () => null),
        markSent: (sid, ids, at) => mutate(sid, (l) => l.map((c) => (ids.includes(c.id) ? { ...c, sentAt: at } : c))),
        unmarkSent: (sid, ids, at) => mutate(sid, (l) => l.map((c) => {
          if (!ids.includes(c.id) || c.sentAt !== at) return c
          const { sentAt: _s, ...rest } = c
          return rest
        })),
      }
    },
    {
      name: STORAGE_KEYS.REVIEW_COMMENTS,
      storage: purdexStorage,
      partialize: (s) => ({ byConversation: s.byConversation }),
      merge: (persisted, current) => {
        const raw = (persisted as { byConversation?: unknown } | undefined)?.byConversation
        if (!raw || typeof raw !== 'object') return current
        const byConversation: Record<string, ConversationComments> = {}
        const now = Date.now()
        for (const [sid, v] of Object.entries(raw as Record<string, unknown>)) {
          const e = v as Partial<ConversationComments> | null
          if (!e || typeof e !== 'object' || !Number.isFinite(e.touchedAt) || !Array.isArray(e.comments)) continue
          // old ones go when the app loads, not while this window has them on screen
          if (now - (e.touchedAt as number) > KEEP_MS && !Object.hasOwn(current.byConversation, sid)) continue
          const comments = e.comments.filter(validComment)
          if (comments.length > 0) byConversation[sid] = { touchedAt: e.touchedAt as number, comments }
        }
        return { ...current, byConversation }
      },
    },
  ),
)

// Another window writes the same key: read it again, or the next write here would overwrite it.
syncManager.register(STORAGE_KEYS.REVIEW_COMMENTS, useReviewCommentsStore)
