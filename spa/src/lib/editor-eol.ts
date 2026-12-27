const EOL_RE = /\r\n|\r|\n/g

// Two plain patterns: the alternation \r\n|\r is ~3x slower on a big chunk.
const normalizeChunk = (c: string) => {
  if (c.indexOf('\r') < 0) return c
  const n = c.replace(/\r\n/g, '\n')
  return n.indexOf('\r') < 0 ? n : n.replace(/\r/g, '\n')
}

function split(s: string): { texts: string[]; ends: string[] } {
  const texts: string[] = []
  const ends: string[] = []
  let last = 0
  for (const m of s.matchAll(EOL_RE)) {
    texts.push(s.slice(last, m.index))
    ends.push(m[0])
    last = m.index + m[0].length
  }
  texts.push(s.slice(last))
  return { texts, ends }
}

/**
 * Give `edited` (text in any single EOL; its own endings are ignored) the per-line endings of `original`. O(n), no diff.
 * - Common prefix / suffix lines (by text) keep the ending of their original line; they are found by a char scan and
 *   copied from `original` verbatim, so only the changed middle is split.
 * - In the changed region, line k takes the ending of original region line k; extra lines take the region's last ending;
 *   a pure insertion takes the ending of the line before it (at the file start: the line after).
 * - The last line has no ending, so a final newline follows `edited`.
 * - A non-last line left without an ending takes the nearest one before it, else the first of `original`, else "\n".
 * - A whole replacement (no common lines) therefore maps endings by position: it cannot be restored line by line.
 */
export function restoreLineEndings(original: string, edited: string): string {
  const ol = original.length
  const el = edited.length
  const isEol = (c: number) => c === 10 || c === 13
  // Equal stretches without a CR in `original` are skipped with native compares (halved on a miss, so a difference is found by
  // char steps within MIN_RUN); per-char reads are an order of magnitude slower than memcmp on a 7 MB file.
  const CHUNK = 1 << 16
  const editedCr = edited.indexOf('\r') >= 0
  const MIN_RUN = 64
  // Common lines from the front; po/pe sit at a line start in each string.
  let po = 0
  let pe = 0
  let nextCr = -1
  for (let i = 0, j = 0; ;) {
    if (!editedCr) {
      // Editor text is one EOL (here LF): normalize a chunk of `original` natively and compare it whole.
      let end = Math.min(i + CHUNK, ol)
      let norm = ''
      let ok = false
      while (end - i >= MIN_RUN) {
        if (original.charCodeAt(end - 1) === 13 && original.charCodeAt(end) === 10) end-- // never end inside a CRLF
        const chunk = original.slice(i, end)
        norm = normalizeChunk(chunk)
        if (edited.slice(j, j + norm.length) === norm) { ok = true; break }
        end = i + ((end - i) >> 1)
      }
      if (ok) {
        const k = Math.max(original.lastIndexOf('\n', end - 1), original.lastIndexOf('\r', end - 1))
        if (k >= i) { po = k + 1; pe = j + norm.lastIndexOf('\n') + 1 }
        i = end
        j += norm.length
        continue
      }
    } else if (nextCr < i) { nextCr = original.indexOf('\r', i); if (nextCr < 0) nextCr = ol }
    let run = editedCr ? Math.min(nextCr - i, el - j, CHUNK) : 0
    while (run >= MIN_RUN && !original.startsWith(edited.slice(j, j + run), i)) run >>= 1
    if (run >= MIN_RUN) {
      const k = original.lastIndexOf('\n', i + run - 1)
      if (k >= i) { po = k + 1; pe = j + (k + 1 - i) }
      i += run
      j += run
      continue
    }
    while (i < ol && j < el) {
      const a = original.charCodeAt(i)
      if (a !== edited.charCodeAt(j) || isEol(a)) break
      i++
      j++
    }
    if (i >= ol && j >= el) return original // every line matched
    if (i >= ol || j >= el || !isEol(original.charCodeAt(i)) || !isEol(edited.charCodeAt(j))) break
    i += original.charCodeAt(i) === 13 && original.charCodeAt(i + 1) === 10 ? 2 : 1
    j += edited.charCodeAt(j) === 13 && edited.charCodeAt(j + 1) === 10 ? 2 : 1
    po = i
    pe = j
  }
  // Common lines from the back, never crossing the prefix; so/se sit at a line start.
  let so = ol
  let se = el
  let suffix = false
  let lastCr = ol
  for (let i = ol, j = el; ;) {
    if ((i <= po || isEol(original.charCodeAt(i - 1))) && (j <= pe || isEol(edited.charCodeAt(j - 1)))) {
      so = i
      se = j
      suffix = true
      if (i <= po || j <= pe) break
      i -= original.charCodeAt(i - 1) === 10 && i - 2 >= po && original.charCodeAt(i - 2) === 13 ? 2 : 1
      j -= edited.charCodeAt(j - 1) === 10 && j - 2 >= pe && edited.charCodeAt(j - 2) === 13 ? 2 : 1
      continue
    }
    if (i <= po || j <= pe) break
    if (!editedCr) {
      let start = Math.max(i - CHUNK, po)
      let norm = ''
      let ok = false
      while (i - start >= MIN_RUN) {
        if (original.charCodeAt(start) === 10 && original.charCodeAt(start - 1) === 13) start++ // never start inside a CRLF
        const chunk = original.slice(start, i)
        norm = normalizeChunk(chunk)
        if (j - norm.length >= pe && edited.slice(j - norm.length, j) === norm) { ok = true; break }
        start = i - ((i - start) >> 1)
      }
      if (ok) {
        const a = original.indexOf('\n', start)
        const b = original.indexOf('\r', start)
        const k = a < 0 || (b >= 0 && b < a) ? b : a
        if (k >= 0 && k < i) {
          so = k + (original.charCodeAt(k) === 13 && original.charCodeAt(k + 1) === 10 ? 2 : 1)
          se = j - norm.length + norm.indexOf('\n') + 1
          suffix = true
        }
        i = start
        j -= norm.length
        continue
      }
    } else if (lastCr >= i) lastCr = original.lastIndexOf('\r', i - 1)
    let run = editedCr ? Math.min(i - po, j - pe, i - 1 - lastCr, CHUNK) : 0
    let ok = false
    while (run >= MIN_RUN) {
      while (run >= MIN_RUN && original.charCodeAt(i - run) === 10 && (original.charCodeAt(i - run - 1) === 13 || edited.charCodeAt(j - run - 1) === 13)) run-- // never start inside a CRLF
      if (run >= MIN_RUN && original.startsWith(edited.slice(j - run, j), i - run)) { ok = true; break }
      run >>= 1
    }
    if (ok) {
      const k = original.indexOf('\n', i - run)
      if (k >= 0 && k < i) { so = k + 1; se = j - (i - so); suffix = true }
      i -= run
      j -= run
      continue
    }
    const i0 = i
    while (i > po && j > pe) {
      const a = original.charCodeAt(i - 1)
      if (a !== edited.charCodeAt(j - 1) || isEol(a)) break
      i--
      j--
    }
    if (i === i0) break
  }
  const o = split(original.slice(po, so))
  const e = split(edited.slice(pe, se))
  if (suffix) { o.texts.pop(); e.texts.pop() } // the slice ends at a line start: the empty tail is no line
  const first = original.match(/\r\n|\r|\n/)?.[0]
  const before = po > 0 ? (original.charCodeAt(po - 1) === 10 && original.charCodeAt(po - 2) === 13 ? '\r\n' : original[po - 1]) : undefined
  const oc = o.texts.length
  // Pure insertion: the line before; at the file start, the line after (the suffix's first ending).
  const insertEnd = before ?? (suffix ? original.slice(so).match(/^(?:\r\n|\r|\n)/)?.[0] : undefined) ?? first ?? ''
  let prev = before ?? first ?? '\n'
  let mid = ''
  for (let k = 0; k < e.texts.length; k++) {
    let end = ''
    if (suffix || k < e.texts.length - 1) {
      end = (oc > 0 ? o.ends[Math.min(k, oc - 1)] : po > 0 ? before : insertEnd) ?? ''
      if (end === '') end = prev
      prev = end
    }
    mid += e.texts[k] + end
  }
  return original.slice(0, po) + mid + original.slice(so)
}

export function toSingleEol(text: string, eol: '\r\n' | '\n'): string {
  return text.replace(EOL_RE, eol)
}
