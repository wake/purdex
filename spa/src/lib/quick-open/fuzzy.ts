export interface RankedFile {
  path: string
  score: number
  /** Indexes into `path` of the matched characters. */
  hits: number[]
}

/** Per-character case fold (upper then lower): ς, σ and Σ all become σ, and İ still expands to i̇. Both sides use it. */
const fold = (c: string) => Array.from(c.toUpperCase().toLowerCase())

const isBoundary = (p: string, i: number) => i === 0 || '/-_.'.includes(p[i - 1]) || (p[i - 1] === p[i - 1].toLowerCase() && p[i] !== p[i].toLowerCase())

/** Greedy in-order match of the lowercased query code points in `p` from `from`; hits are UTF-16 offsets into `p`. Null when it is not a subsequence. */
function match(p: string, want: string[], from: number): number[] | null {
  const hits: number[] = []
  let k = 0
  // Lowercase each original character on its own (İ becomes two code points) so every match maps back to a UTF-16 offset in `p`.
  for (let i = from; i < p.length && k < want.length; ) {
    const ch = String.fromCodePoint(p.codePointAt(i)!)
    for (const c of fold(ch)) {
      if (k < want.length && c === want[k]) {
        if (hits[hits.length - 1] !== i) hits.push(i)
        k++
      }
    }
    i += ch.length
  }
  return k === want.length ? hits : null
}

function score(p: string, hits: number[], nameStart: number): number {
  let s = 0
  hits.forEach((h, i) => {
    if (h >= nameStart) s += 10
    if (isBoundary(p, h)) s += 8
    if (i > 0 && h === hits[i - 1] + 1) s += 6
  })
  return s - p.length * 0.1
}

/** Subsequence ranking; a match inside the filename (last segment) beats one that needs the folders. */
export function rankFiles(files: string[], query: string, limit = 50): RankedFile[] {
  // Same fold as the path side, character by character: lowercasing the whole string is context-sensitive (final Σ → ς).
  const q = Array.from(query.replace(/\s+/g, '')).flatMap(fold)
  if (!q.length) return files.slice(0, limit).map((path) => ({ path, score: 0, hits: [] }))
  const out: RankedFile[] = []
  for (const path of files) {
    const nameStart = path.lastIndexOf('/') + 1
    const hits = match(path, q, nameStart) ?? match(path, q, 0)
    if (hits) out.push({ path, score: score(path, hits, nameStart), hits })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}
