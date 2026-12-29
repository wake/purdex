// spa/src/components/deck/SearchTab.tsx — the sidebar's search of the whole conversation (spec §4.4): the word is the ⌘F bar's, the daemon
// searches it newest first in batches. A click brings the message into view through the store's `jumpTo`, then lets the bar go to the hit
// when the drawn text holds the word, else jumps to the message.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useCoarseNow } from '../../hooks/useCoarseNow'
import { ConversationApiError, searchConversation, type SearchHit } from '../../lib/conversations/api'
import { userCaption } from '../../lib/conversations/deck-format'
import { findKey, readFind, seekFind, useFindState } from '../../lib/conversations/find-memory'
import { agentUnitId, chatUnits, deckUnits, outputUnitId, userUnitId } from '../../lib/conversations/find-units'
import { requestJump } from '../../lib/conversations/jump-memory'
import { collapseSidebar, readSidebar, setSidebarList } from '../../lib/conversations/sidebar-memory'
import type { SidebarContentProps } from '../../lib/conversations/sidebar-tabs'
import { normalizeQuery, searchPattern } from '../../lib/nex/transcript-search'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { conversationKey, useConversationStore } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { ModelIcon } from '../team/ModelIcon'
import { familyOf } from '../team/model-family'
import { EAGER_TURNS } from './deck-reveal'
import { usePagedList } from './usePagedList'

const BATCH = 30
const DEBOUNCE_MS = 250
/** The daemon's limit, in code points. */
const MAX_CHARS = 256
/** 4xx codes that another try (from the start) does mend; `usePagedList` handles them. */
const CURSOR_CODES = ['cursor_stale', 'bad_cursor']

/** The word as it is sent, or null when it does not search. */
function searchable(query: string): string | null {
  const q = normalizeQuery(query)
  return q === null || [...q].length > MAX_CHARS ? null : q
}

function marked(text: string, q: string): ReactNode[] {
  const out: ReactNode[] = []
  let at = 0
  for (const m of text.matchAll(searchPattern(q)!)) {
    out.push(text.slice(at, m.index), <mark key={m.index} className="rounded-[3px] bg-accent/20 text-text-primary">{m[0]}</mark>)
    at = m.index + m[0].length
  }
  out.push(text.slice(at))
  return out
}

export function SearchTab(props: SidebarContentProps) {
  const { paneKey, binding, sessionId } = props
  const q = searchable(useFindState(findKey(paneKey, sessionId)).query)
  // The word that is searched: it follows the typing after a pause, and a word that does not search at once. A mount takes it at once
  // only when its list is already there (coming back to the tab asks nothing); any other word waits the pause like a typed one.
  const [applied, setApplied] = useState(() => ((readSidebar(paneKey, binding).lists.search as { key?: string } | undefined)?.key === q ? q : null))
  useEffect(() => {
    const id = setTimeout(() => setApplied(q), q === null ? 0 : DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [q])
  const shown = q === null ? null : applied
  useLayoutEffect(() => { if (shown === null) setSidebarList(paneKey, binding, 'search', undefined) }, [shown, paneKey, binding])
  return shown === null ? null : <Results {...props} q={shown} />
}

function Results({ paneKey, binding, hostId, sessionId, narrow, q }: SidebarContentProps & { q: string }) {
  const t = useI18nStore((s) => s.t)
  const now = useCoarseNow()
  // The sidebar's content area is what scrolls.
  const root = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState<HTMLElement | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => { root.current = node; setBox(node?.parentElement ?? null) }, [])
  const [gone, setGone] = useState<string | null>(null)
  const list = usePagedList<SearchHit>({
    paneKey, binding, tab: 'search', listKey: q, box,
    fetchPage: (cursor, signal) => searchConversation(hostId, sessionId, { q, cursor, limit: BATCH, signal }).then(
      (p) => ({ items: p.results, cursor: p.cursor }),
      (err) => {
        // Any other 4xx says the same however often it is asked: the list ends here, and draws nothing.
        if (!(err instanceof ConversationApiError) || err.status < 400 || err.status >= 500 || CURSOR_CODES.includes(err.code)) throw err
        return { items: [], note: 'refused' }
      },
    ),
  })
  const conv = conversationKey(hostId, sessionId)
  const model = useConversationStore((s) => s.byKey[conv]?.doc.header?.usage?.model)

  // Set in the effect too: StrictMode runs the cleanup once before the instance is really up.
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const open = async (r: SearchHit) => {
    setGone(null)
    const result = await useConversationStore.getState().jumpTo(hostId, sessionId, r.item_id)
    if (result === 'item_not_found' || result === 'item_not_shown') setGone(r.item_id)
    if (result !== 'ok') return
    const key = findKey(paneKey, sessionId)
    const ids = r.kind === 'agent' ? [agentUnitId(r.item_id)] : [userUnitId(r.item_id), outputUnitId(r.item_id)]
    // The tab that asked and its word may both be gone by now (another tab, the bar closed, more typing).
    const current = mounted.current && searchable(readFind(key).query) === q
    // `jumpTo` may already have moved the window to the item's part, so the click's scroll still has to happen.
    if (!current) { requestJump(key, { unitId: ids[0], turnIndex: r.turn_index }); return }
    const chat = root.current?.closest('[data-testid="session-view-chat"]') != null
    const entry = useConversationStore.getState().byKey[conv]
    const turns = entry?.doc.turns ?? []
    const units = chat ? chatUnits(turns) : deckUnits(turns, EAGER_TURNS, entry?.subagents)
    const unit = units.find((u) => ids.includes(u.id))
    if (unit && searchPattern(q)!.test(unit.text)) seekFind(key, { unitId: unit.id, ordinal: 0, unitPos: -1 })
    else requestJump(key, { unitId: unit?.id ?? ids[0], turnIndex: r.turn_index })
    // Only while the tab that asked is still the open one: the reader may have opened another, or this one again, while the jump was out.
    if (narrow && readSidebar(paneKey, binding).tab === 'search') collapseSidebar(paneKey, binding)
  }

  const who = (r: SearchHit): ReactNode => {
    if (r.kind === 'agent') return <ModelIcon model={familyOf(model) ?? 'opus'} size={11} />
    const cap = userCaption({ source: r.source ?? 'user', from: r.from, at: r.at })
    if (cap.kind === 'from') return cap.name || t('deck.user.peer')
    if (cap.kind === 'background') return t('deck.user.background')
    if (cap.kind === 'schedule') return t('deck.user.schedule')
    // `deck.user.you` without its time: the row has its own.
    return t('deck.user.you', { time: '' }).replace(/[\s·]+$/, '')
  }

  return (
    <div ref={attach}>
      {list?.note === 'refused' ? null : (
        <>
          <ul>
            {list?.items.map((r) => (
              <li key={r.item_id} data-testid="search-row">
                <button type="button" onClick={() => void open(r)} className="block w-full cursor-pointer px-3 py-2 text-left hover:bg-surface-hover">
                  <span className="flex items-center gap-1.5 deck-t-down text-text-muted">
                    <span>{formatHandoffTime(r.at, now)}</span>
                    <span data-testid="search-who" className="flex min-w-0 items-center truncate">{who(r)}</span>
                  </span>
                  <span className="line-clamp-3 break-words deck-t-base text-text-primary">{marked(r.snippet, q)}</span>
                </button>
                {gone === r.item_id && <p className="px-3 pb-2 deck-t-down text-text-muted">{t('panel.gone')}</p>}
              </li>
            ))}
          </ul>
          <p className="px-3 py-2 text-center deck-t-down text-text-muted">
            {t(!list?.done ? 'deck.paging' : list.items.length ? 'deck.history_start' : 'room.search.none')}
          </p>
        </>
      )}
    </div>
  )
}
