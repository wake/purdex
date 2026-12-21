// spa/src/lib/git-review/review-message.ts — the text sent back to the agent for the saved comments (spec §5.3). Sent to an agent, so it is
// not translated. All wording is in WORDING: changing it is a change to one place.
import { MAX_PROMPT_BYTES, normalizePrompt, utf8Bytes } from '../conversations/send-plan'

export const WORDING = {
  single: '請依下列行內評論修改，不要 commit。',
  part: (k: number, n: number) => `行內評論第 ${k} 則，共 ${n} 則。還有後續，先不要動手。`,
  lastPart: (n: number) => `行內評論第 ${n} 則，共 ${n} 則。`,
  lastFooter: '請依上列評論修改，不要 commit。',
}

export interface ReviewItem { id: string; path: string; line: number; lineText: string; body: string }
export interface ReviewBatch { text: string; ids: string[] }

/** The daemon appends a space after a trailing backslash (typed_submit.go), so one byte is kept free. */
const LIMIT = MAX_PROMPT_BYTES - 1
const QUOTE_CHARS = 120
/** Item numbers are counted with this many digits when asking whether a lone comment fits: more comments than that is not a case. */
const WIDEST_COUNT = 9999

const bytes = (s: string): number => utf8Bytes(normalizePrompt(s))
const quote = (s: string): string => Array.from(s).slice(0, QUOTE_CHARS).join('')
const itemText = (i: ReviewItem): string => `${i.path}:${i.line}\n> ${quote(i.lineText)}\n${i.body}`
const join = (items: ReviewItem[]): string => items.map(itemText).join('\n\n')
const withHeader = (head: string, items: ReviewItem[], foot?: string): string => `${head}\n\n${join(items)}${foot ? `\n\n${foot}` : ''}`

/** Sorted by path, line, then the order given. */
function sorted(items: ReviewItem[]): ReviewItem[] {
  return items.map((it, n) => ({ it, n })).sort((a, b) => (a.it.path < b.it.path ? -1 : a.it.path > b.it.path ? 1 : a.it.line - b.it.line || a.n - b.n)).map((x) => x.it)
}

const lastText = (items: ReviewItem[], total: number): string => withHeader(WORDING.lastPart(total), items, WORDING.lastFooter)
const partText = (items: ReviewItem[], k: number, total: number): string => withHeader(WORDING.part(k, total), items)

/** One message when it fits; else split between comments (never inside one), every part numbered, only the last one asking for the change. */
export function buildBatches(input: ReviewItem[]): ReviewBatch[] {
  const items = sorted(input)
  if (items.length === 0) return []
  const single = withHeader(WORDING.single, items)
  if (bytes(single) <= LIMIT) return [{ text: single, ids: items.map((i) => i.id) }]
  // How many messages there will be is known only at the end: measured with the number of comments, which is never smaller, then written for real.
  const total = items.length
  const parts: ReviewItem[][] = []
  let rest = items
  while (rest.length > 0) {
    // 1 comment always goes out, even when it cannot fit: `fits` is what keeps such a comment from being saved
    if (bytes(lastText(rest, total)) <= LIMIT || rest.length === 1) { parts.push(rest); break }
    let n = 1
    while (n < rest.length - 1 && bytes(partText(rest.slice(0, n + 1), total, total)) <= LIMIT) n++
    parts.push(rest.slice(0, n))
    rest = rest.slice(n)
  }
  return parts.map((p, i) => ({
    text: i === parts.length - 1 ? lastText(p, parts.length) : partText(p, i + 1, parts.length), ids: p.map((x) => x.id),
  }))
}

/** Whether this comment, alone in a message of either part format, stays within the limit. The card refuses to save one that does not. */
export function fits(item: Omit<ReviewItem, 'id'>): boolean {
  const it = { ...item, id: '' }
  return bytes(lastText([it], WIDEST_COUNT)) <= LIMIT && bytes(partText([it], WIDEST_COUNT, WIDEST_COUNT)) <= LIMIT
}
