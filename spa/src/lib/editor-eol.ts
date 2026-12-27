const EOL_RE = /\r\n|\r|\n/g
const CHUNK = 1 << 16

interface Analysis {
  original: string
  norm: string // `original` with every ending as '\n'
  starts: number[] // offset in `original` where each segment starts (+ a sentinel: its length)
  normStarts: number[] // the same offsets in `norm`
  ends: string[] // each segment's ending; the last is ''
}

// shortcut: one entry, a switch between two mixed buffers re-analyses (~100 ms on 7 MB); upgrade to a small LRU if that shows.
let cache: Analysis | null = null

function analyse(original: string): Analysis {
  const starts = [0]
  const normStarts = [0]
  const ends: string[] = []
  let extra = 0
  for (const m of original.matchAll(EOL_RE)) {
    const next = m.index + m[0].length
    extra += m[0].length - 1
    ends.push(m[0])
    starts.push(next)
    normStarts.push(next - extra)
  }
  ends.push('')
  starts.push(original.length) // sentinels: "no suffix" is index n
  const norm = toSingleEol(original, '\n')
  normStarts.push(norm.length)
  return { original, norm, starts, normStarts, ends }
}

// Equal chars from the front (or back, `back`), at most `limit`: 64 KiB chunks by native compare, then char by char in the first differing one.
function common(a: string, b: string, limit: number, back: boolean): number {
  const at = (s: string, i: number) => s.charCodeAt(back ? s.length - 1 - i : i)
  const part = (s: string, i: number) => (back ? s.slice(s.length - i - CHUNK, s.length - i) : s.slice(i, i + CHUNK))
  let i = 0
  while (i + CHUNK <= limit && part(a, i) === part(b, i)) i += CHUNK
  while (i < limit && at(a, i) === at(b, i)) i++
  return i
}

/** First index in `xs` (sorted) with xs[i] >= x. */
function lowerBound(xs: number[], x: number): number {
  let lo = 0
  let hi = xs.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (xs[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Give `edited` (text in any single EOL; its own endings are ignored) the per-line endings of `original`. O(n), no diff.
 * - Common prefix / suffix lines (by text) keep the ending of their original line.
 * - In the changed region, line k takes the ending of original region line k; extra lines take the region's last ending;
 *   a pure insertion takes the ending of the line before it (at the file start: the line after).
 * - The last line has no ending, so a final newline follows `edited`.
 * - A non-last line left without an ending takes the nearest one before it, else the first of `original`, else "\n".
 * - A whole replacement (no common lines) therefore maps endings by position: it cannot be restored line by line.
 * The original's lines are analysed once and cached (it is the same string on every keystroke); a call then costs the compare
 * of the two texts in chunks plus the changed middle.
 */
export function restoreLineEndings(original: string, edited: string): string {
  if (cache?.original !== original) cache = analyse(original)
  const { norm, starts, normStarts, ends } = cache
  const n = ends.length
  const e = edited.indexOf('\r') < 0 ? edited : toSingleEol(edited, '\n')
  if (e === norm) return original
  const cp = common(norm, e, Math.min(norm.length, e.length), false)
  const p = Math.min(lowerBound(normStarts, cp + 1) - 1, n - 1) // segments 0..p-1 end (with their '\n') inside the common prefix
  const pe = normStarts[p]
  // Suffix lines: start inside the common suffix, after the prefix lines, and begin a line in `e` too.
  const cs = common(norm, e, Math.min(norm.length, e.length) - pe, true)
  const shift = e.length - norm.length
  let k = Math.min(lowerBound(normStarts, Math.max(norm.length - cs, pe - shift)), n)
  if (k < n) {
    const at = normStarts[k] + shift
    if (at !== pe && at !== 0 && e.charCodeAt(at - 1) !== 10) k++ // starts mid-line in `e`: the next segment is safely inside
  }
  const suffix = k < n
  const es = suffix ? normStarts[k] + shift : e.length
  const o = ends.slice(p, k)
  const texts = e.slice(pe, es).split('\n')
  if (suffix) texts.pop() // the slice ends at a line start: the empty tail is no line
  const oc = o.length
  // Pure insertion: the line before; at the file start, the line after.
  const insertEnd = p > 0 ? ends[p - 1] : ends[k] ?? ''
  let prev = p > 0 ? ends[p - 1] : n > 1 ? ends[0] : '\n'
  let mid = ''
  for (let i = 0; i < texts.length; i++) {
    let end = ''
    if (suffix || i < texts.length - 1) {
      end = (oc > 0 ? o[Math.min(i, oc - 1)] : insertEnd) ?? ''
      if (end === '') end = prev
      prev = end
    }
    mid += texts[i] + end
  }
  return original.slice(0, starts[p]) + mid + original.slice(starts[k])
}

export function toSingleEol(text: string, eol: '\r\n' | '\n'): string {
  if (eol === '\r\n') return text.replace(EOL_RE, eol)
  const lf = text.replace(/\r\n/g, '\n') // two plain patterns: the alternation is ~3x slower on a big text
  return lf.indexOf('\r') < 0 ? lf : lf.replace(/\r/g, '\n')
}
