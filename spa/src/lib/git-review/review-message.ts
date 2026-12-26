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

/** The words around the parts of a message; `single` heads a lone message (no numbering, no footer). */
export interface BatchWording {
  single: string
  part: (k: number, n: number) => string
  lastPart: (n: number) => string
  lastFooter: string
}

const withHeader = (head: string, parts: string[], foot?: string): string => `${head}\n\n${parts.join('\n\n')}${foot ? `\n\n${foot}` : ''}`

/** Sorted by path, line, then the order given. */
function sorted(items: ReviewItem[]): ReviewItem[] {
  return items.map((it, n) => ({ it, n })).sort((a, b) => (a.it.path < b.it.path ? -1 : a.it.path > b.it.path ? 1 : a.it.line - b.it.line || a.n - b.n)).map((x) => x.it)
}

const lastText = (w: BatchWording, parts: string[], total: number): string => withHeader(w.lastPart(total), parts, w.lastFooter)
const partText = (w: BatchWording, parts: string[], k: number, total: number): string => withHeader(w.part(k, total), parts, undefined)

/**
 * One message when it fits; else split between parts (never inside one), every message numbered, only the last one asking for the work.
 * `count` is how many of the given parts the message holds, in order.
 */
export function splitBatches(parts: string[], w: BatchWording): Array<{ text: string; count: number }> {
  if (parts.length === 0) return []
  const single = withHeader(w.single, parts)
  if (bytes(single) <= LIMIT) return [{ text: single, count: parts.length }]
  // How many messages there will be is known only at the end: measured with the number of parts, which is never smaller, then written for real.
  const total = parts.length
  const groups: string[][] = []
  let rest = parts
  while (rest.length > 0) {
    // 1 part always goes out, even when it cannot fit: `fits` is what keeps such a comment from being saved
    if (bytes(lastText(w, rest, total)) <= LIMIT || rest.length === 1) { groups.push(rest); break }
    let n = 1
    while (n < rest.length - 1 && bytes(partText(w, rest.slice(0, n + 1), total, total)) <= LIMIT) n++
    groups.push(rest.slice(0, n))
    rest = rest.slice(n)
  }
  return groups.map((g, i) => ({ text: i === groups.length - 1 ? lastText(w, g, groups.length) : partText(w, g, i + 1, groups.length), count: g.length }))
}

/** Same as `splitBatches`, for the saved comments (sorted first); each message carries the ids of its comments. */
export function buildBatches(input: ReviewItem[]): ReviewBatch[] {
  const items = sorted(input)
  let from = 0
  return splitBatches(items.map(itemText), WORDING).map(({ text, count }) => {
    const ids = items.slice(from, from + count).map((i) => i.id)
    from += count
    return { text, ids }
  })
}

/** Whether this comment, alone in a message of either part format, stays within the limit. The card refuses to save one that does not. */
export function fits(item: Omit<ReviewItem, 'id'>): boolean {
  const one = [itemText({ ...item, id: '' })]
  return bytes(lastText(WORDING, one, WIDEST_COUNT)) <= LIMIT && bytes(partText(WORDING, one, WIDEST_COUNT, WIDEST_COUNT)) <= LIMIT
}
