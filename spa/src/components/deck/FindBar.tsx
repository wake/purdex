// spa/src/components/deck/FindBar.tsx — the ⌘F search bar of the deck and of the chat (#2665): a slim bar above the stream with the input,
// `n / m`, previous / next and close. Enter = next, Shift+Enter = previous, Esc = close. It searches the data (`units`, find-units.ts)
// and marks the DOM (search-highlight.ts); the matching core is lib/nex/transcript-search.ts, the same one the worker room used.
//
// - **State is outside** (find-memory.ts, CLAUDE.md tab-hosted rule): the word, the match the reader stands on and the window of kept matches
//   survive a tab switch and a deck ⇄ chat switch. The current match is remembered as (unit, ordinal), so a message landing before it does not
//   move it; gone, the nearest following one takes over. The units differ between the two views: `relocate` re-seats it on the new ones.
// - **Index**: the caller builds `units` only while the bar is open (an open bar with an empty query still builds none that matter: nothing
//   searches below the minimum length). Typing re-runs `findMatches` once per keystroke.
// - **Moving** to a match expands its `reveal` keys first (a far-off turn that is drawn as plain text, a fold); the layout effect that sees
//   them still closed expands them and returns, and the one after that commit marks and scrolls.
// - **Marks** are Ranges over live text nodes, which collapse when React replaces them, so they are re-applied after every commit that can
//   touch the units — without scrolling: only moving scrolls.
// - The stream holds its bottom-follow while the bar is open (`useTranscriptScroll` hold), so a streaming reply cannot pull the reader off a
//   match; every jump releases it too (`onJump`), since a match on the last screen leaves the box close enough to the end to read as "at the bottom".
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FindBarFrame } from '../FindBarFrame'
import { useI18nStore } from '../../stores/useI18nStore'
import {
  ANCHOR_END, ANCHOR_START, anchorOrdinal, anchorPosition, findCurrent, findMatches, firstAtOrAfter, matchIdentity, normalizeQuery, relocate,
  SEARCH_MATCH_LIMIT, unitAnchor, type SearchResult, type SearchUnit, type UnitAnchor,
} from '../../lib/nex/transcript-search'
import { clearSearchHighlights, firstUnitInView, highlightSearch } from '../../lib/nex/search-highlight'
import { patchFind, useFindAutoFocus, useFindState } from '../../lib/conversations/find-memory'
import { dropEnd, hasEnd } from '../../lib/conversations/jump-memory'
import type { FoldStore } from '../room/fold-context'

export interface FindBarProps {
  /** The find-memory key (`findKey(paneId, sessionId)`). */
  memoryKey: string
  /** Whose marks these are (search-highlight owners): the pane id. */
  owner: string
  /** The stream's scroll box, as state: a view switch mounts a new one and the marks must follow it. */
  container: HTMLElement | null
  units: readonly SearchUnit[]
  fold: FoldStore
  onClose: () => void
  /** Called after every jump to a match: the stream releases its bottom-follow, so a match on the last screen stays put. */
  onJump?: () => void
  /** The tab is in front and this is its focus pane (`useFindAutoFocus`). */
  isFocusTarget: boolean
}

const NO_RESULT: SearchResult = { matches: [], truncated: false, truncatedBefore: false, truncatedAfter: false }

/** Where a stream opens: its end, at once. */
function scrollToEnd(el: HTMLElement): void {
  el.scrollTop = el.scrollHeight
}

/** `findMatches` remembering its last answer: a keystroke computes it once in onChange, and the render that follows asks again. */
function finder(units: readonly SearchUnit[]) {
  let last: { query: string; at: number; ordinal: number; result: SearchResult } | null = null
  return (query: string, anchor: UnitAnchor): SearchResult => {
    const at = anchorPosition(units, anchor)
    const ordinal = anchorOrdinal(units, anchor)
    if (last && last.query === query && last.at === at && last.ordinal === ordinal) return last.result
    last = { query, at, ordinal, result: findMatches(units, query, SEARCH_MATCH_LIMIT, at, ordinal) }
    return last.result
  }
}

/** How long the DOM must be quiet before the marks are laid again after it was redrawn under them. */
const REMARK_MS = 120

export function FindBar({ memoryKey, owner, container, units, fold, onClose, onJump, isFocusTarget }: FindBarProps) {
  const t = useI18nStore((s) => s.t)
  const find = useFindState(memoryKey)
  const { query, sel, win, focus, seek } = find
  const autoFocus = useFindAutoFocus(find, isFocusTarget)
  // Set by whatever moves to a match (typing, next, previous, coming back to the bar); the layout effect scrolls once and clears it.
  // A bar that mounts with a search already in it (a tab or view switch) takes the reader to the match again — unless they have
  // asked for the end since and it is not there yet (#4567): neither this mount nor the seek it finds may pull them back.
  const [mount] = useState(() => ({ toEnd: hasEnd(memoryKey), seek }))
  const wantScroll = useRef(!mount.toEnd)
  // Bumped by every step: one that wraps round to the same match changes nothing else the scrolling effect watches (#4573).
  const [step, setStep] = useState(0)
  const searching = normalizeQuery(query) !== null
  const search = useMemo(() => finder(units), [units])

  // The units changed (a message landing): re-seat the current match and the window on these units. (After the commit: the memory is an
  // external store, which a render must not write.)
  const prevUnits = useRef(units)
  useLayoutEffect(() => {
    const prev = prevUnits.current
    if (prev === units) return
    prevUnits.current = units
    patchFind(memoryKey, sel ? { sel: relocate(prev, units, sel), win: relocate(prev, units, win) } : { win: relocate(prev, units, win) })
  }, [units, memoryKey, sel, win])
  const { matches, truncated, truncatedBefore, truncatedAfter } = searching ? search(query, win) : NO_RESULT
  const current = useMemo(() => findCurrent(units, matches, sel), [units, matches, sel])

  // `seekFind` from outside the bar (a sidebar result). Declared before the effect below, which does the scrolling.
  useLayoutEffect(() => { if (seek && !(mount.toEnd && seek === mount.seek)) wantScroll.current = true }, [seek, mount])

  // A mount with no current match takes the reader to the bottom, where a stream opens (it does not place itself while the bar holds it).
  const toBottom = useRef(true)
  useLayoutEffect(() => {
    if (!container?.isConnected) return
    const match = matches[current]
    if (toBottom.current && (!searching || !match)) scrollToEnd(container)
    toBottom.current = false
    if (!searching) {
      clearSearchHighlights(owner)
      return
    }
    if (wantScroll.current && match && match.reveal.some((key) => !fold.isExpanded(key))) {
      // Not on screen yet: open what hides it; this runs again after that commit.
      fold.expand(match.reveal)
      return
    }
    const jump = wantScroll.current && current >= 0
    highlightSearch(owner, container, query, matches, current, { scroll: wantScroll.current })
    wantScroll.current = false
    if (jump) onJump?.()
  }, [owner, container, searching, query, matches, current, fold, units, onJump, seek, step])

  useLayoutEffect(() => () => clearSearchHighlights(owner), [owner])

  // The DOM changes under the marks without any of the above changing: a far turn swaps to its real markdown as the reader nears it, a
  // thumbnail settles, a streaming reply grows. React replaces the text nodes, the Ranges collapse — so mark again (without scrolling).
  const latest = useRef({ query, matches, current, searching })
  useLayoutEffect(() => { latest.current = { query, matches, current, searching } })
  useEffect(() => {
    if (!container || typeof MutationObserver === 'undefined') return
    let timer: ReturnType<typeof setTimeout> | null = null
    // Coalesced: a streaming reply changes the DOM every frame, and marking again scans every unit on screen. Quiet for REMARK_MS first.
    const observer = new MutationObserver(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const l = latest.current
        if (l.searching && container.isConnected) highlightSearch(owner, container, l.query, l.matches, l.current, { scroll: false })
      }, REMARK_MS)
    })
    observer.observe(container, { childList: true, subtree: true, characterData: true })
    return () => { observer.disconnect(); if (timer) clearTimeout(timer) }
  }, [container, owner])

  // A query refining one that had a match stays on it (or the next one); a new search starts at the first match at or below the top of the
  // viewport, else wraps to the first, like a browser's find.
  const onChange = (value: string) => {
    wantScroll.current = true
    if (normalizeQuery(value) === null) {
      patchFind(memoryKey, { query: value, sel: null })
      return
    }
    dropEnd(memoryKey)
    if (sel) {
      const { matches: refined } = search(value, win)
      patchFind(memoryKey, { query: value, sel: matchIdentity(units, refined, findCurrent(units, refined, sel)) })
      return
    }
    let anchor = unitAnchor(units, container?.isConnected ? firstUnitInView(container) : null)
    let result = search(value, anchor)
    let i = firstAtOrAfter(units, result.matches, anchorPosition(units, anchor))
    if (i < 0) {
      // Nothing from the viewport down: the very first match.
      if (result.truncatedBefore) {
        anchor = ANCHOR_START
        result = search(value, anchor)
      }
      i = 0
    }
    patchFind(memoryKey, { query: value, win: anchor, sel: matchIdentity(units, result.matches, i) })
  }

  // One step. Past an end of the kept matches it re-centres them on where it goes: past the last, onto the ones that follow when some were
  // cut, else round to the very first; before the first, likewise backwards.
  const move = (delta: 1 | -1) => {
    const n = matches.length
    if (n === 0) return
    dropEnd(memoryKey)
    wantScroll.current = true
    setStep((s) => s + 1)
    const i = current < 0 ? 0 : current + delta
    if (i >= 0 && i < n) {
      patchFind(memoryKey, { sel: matchIdentity(units, matches, i) })
      return
    }
    const edge = matches[i < 0 ? 0 : n - 1]
    const cut = i < 0 ? truncatedBefore : truncatedAfter
    let anchor: UnitAnchor
    let result: SearchResult
    let j: number
    if (cut) {
      // Onwards: re-centre on the edge match itself — not its unit, which may hold more matches than the window — and step from it there.
      anchor = { ...unitAnchor(units, edge.unitId), ordinal: edge.ordinal }
      result = search(query, anchor)
      const at = findCurrent(units, result.matches, matchIdentity(units, [edge], 0))
      j = Math.max(0, Math.min(result.matches.length - 1, at + delta))
    } else {
      // Round: the very first (or last) match, recomputing only if it was cut.
      anchor = i < 0 ? (truncatedAfter ? ANCHOR_END : win) : (truncatedBefore ? ANCHOR_START : win)
      result = search(query, anchor)
      j = i < 0 ? result.matches.length - 1 : 0
    }
    patchFind(memoryKey, { win: anchor, sel: matchIdentity(units, result.matches, j) })
  }

  const count = !searching ? ''
    : matches.length === 0 ? t('room.search.none')
    : t(truncated ? 'room.search.count_more' : 'room.search.count', { current: current + 1, total: matches.length })

  return (
    <FindBarFrame query={query} focus={focus} autoFocus={autoFocus} placeholder={t('room.search.placeholder')} count={count} canStep={matches.length > 0}
      onQueryChange={onChange} onStep={move} onClose={onClose} />
  )
}
