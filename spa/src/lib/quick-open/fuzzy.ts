export interface RankedFile {
  path: string
  score: number
  /** Indexes into `path` of the matched characters. */
  hits: number[]
}

const isBoundary = (p: string, i: number) => i === 0 || '/-_.'.includes(p[i - 1]) || (p[i - 1] === p[i - 1].toLowerCase() && p[i] !== p[i].toLowerCase())

/** Greedy in-order match of `q` (lowercase) in `p` from `from`; hits are UTF-16 offsets into `p`. Null when it is not a subsequence. */
function match(p: string, q: string, from: number): number[] | null {
  const want = Array.from(q)
  const hits: number[] = []
  // Compare per character of the original string: lowercasing the whole string can change its length (İ).
  for (let i = from; i < p.length && hits.length < want.length; ) {
    const ch = String.fromCodePoint(p.codePointAt(i)!)
    if (ch.toLowerCase() === want[hits.length]) hits.push(i)
    i += ch.length
  }
  return hits.length === want.length ? hits : null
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
  const q = query.replace(/\s+/g, '').toLowerCase()
  if (!q) return files.slice(0, limit).map((path) => ({ path, score: 0, hits: [] }))
  const out: RankedFile[] = []
  for (const path of files) {
    const nameStart = path.lastIndexOf('/') + 1
    const hits = match(path, q, nameStart) ?? match(path, q, 0)
    if (hits) out.push({ path, score: score(path, hits, nameStart), hits })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}
