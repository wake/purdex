import type { ContentResponse } from '../../lib/file-open/fs-search'

/** The hit's first match of `query` in `preview`, as [start, end), or null. The daemon sends no offsets. */
function matchRange(preview: string, query: string, caseSensitive: boolean): [number, number] | null {
  if (!query) return null
  const hay = caseSensitive ? preview : preview.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  // Lowercasing can change the length (İ); then offsets no longer line up and nothing is bolded.
  if (hay.length !== preview.length) return null
  const at = hay.indexOf(needle)
  return at < 0 ? null : [at, at + needle.length]
}

function Preview({ text, query, caseSensitive }: { text: string; query: string; caseSensitive: boolean }) {
  const r = matchRange(text, query, caseSensitive)
  if (!r) return <>{text}</>
  return <>{text.slice(0, r[0])}<b className="text-text-primary">{text.slice(r[0], r[1])}</b>{text.slice(r[1])}</>
}

interface Props {
  result: ContentResponse
  /** The query the shown result answers, for bolding. */
  query: string
  caseSensitive: boolean
  cur: number
  onHover: (i: number) => void
  onOpen: (i: number) => void
}

/** Hits grouped under their file. Only the hits are options: the file rows are headings, so arrow keys skip them. */
export function ContentResults({ result, query, caseSensitive, cur, onHover, onOpen }: Props) {
  return (
    <ul id="quick-open-list" role="listbox" className="max-h-[50vh] overflow-y-auto">
      {result.matches.map((m, i) => (
        <li key={`${m.path}:${m.line}`} role="presentation">
          {(i === 0 || result.matches[i - 1].path !== m.path) && (
            <div className="px-3 pt-1 truncate text-text-primary">{m.path}</div>
          )}
          <div
            id={`quick-open-opt-${i}`}
            role="option"
            aria-selected={i === cur}
            ref={(el) => { if (i === cur) el?.scrollIntoView?.({ block: 'nearest' }) }}
            onMouseMove={() => onHover(i)}
            onClick={() => onOpen(i)}
            className={`px-3 py-0.5 flex gap-2 cursor-pointer text-text-muted ${i === cur ? 'bg-surface-hover' : ''}`}
          >
            <span className="w-10 shrink-0 text-right tabular-nums">{m.line}</span>
            <span className="truncate"><Preview text={m.preview} query={query} caseSensitive={caseSensitive} /></span>
          </div>
        </li>
      ))}
    </ul>
  )
}
