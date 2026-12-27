const EOL_RE = /\r\n|\r|\n/g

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
 * - Common prefix / suffix lines (by text) keep the ending of their original line.
 * - In the changed region, line k takes the ending of original region line k; extra lines take the region's last ending;
 *   a pure insertion takes the ending of the line before it (at the file start: the line after).
 * - The last line has no ending, so a final newline follows `edited`.
 * - A non-last line left without an ending takes the nearest one before it, else the first of `original`, else "\n".
 * - A whole replacement (no common lines) therefore maps endings by position: it cannot be restored line by line.
 */
export function restoreLineEndings(original: string, edited: string): string {
  const o = split(original)
  const e = split(edited)
  const ol = o.texts.length
  const el = e.texts.length
  let p = 0
  while (p < ol && p < el && o.texts[p] === e.texts[p]) p++
  let s = 0
  while (s < ol - p && s < el - p && o.texts[ol - 1 - s] === e.texts[el - 1 - s]) s++
  const oc = ol - p - s
  const ends: string[] = new Array(el).fill('')
  for (let i = 0; i < p; i++) ends[i] = o.ends[i] ?? ''
  for (let k = 0; k < s; k++) ends[el - 1 - k] = o.ends[ol - 1 - k] ?? ''
  for (let i = p; i < el - s; i++) {
    const k = i - p
    ends[i] = (oc > 0 ? o.ends[p + Math.min(k, oc - 1)] : (p > 0 ? o.ends[p - 1] : o.ends[p])) ?? ''
  }
  let prev = o.ends[0] ?? '\n'
  let out = ''
  for (let i = 0; i < el; i++) {
    let end = i === el - 1 ? '' : ends[i]
    if (i < el - 1) { if (end === '') end = prev; prev = end }
    out += e.texts[i] + end
  }
  return out
}

export function toSingleEol(text: string, eol: '\r\n' | '\n'): string {
  return text.replace(EOL_RE, eol)
}
