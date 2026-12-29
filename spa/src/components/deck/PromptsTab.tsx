// spa/src/components/deck/PromptsTab.tsx — the sidebar's "my messages" (spec §4.3): the person's own messages, newest at the bottom (kept
// newest first, drawn reversed; `use-newest-last` holds the place), read in batches from the daemon as the reader goes up; newer ones of the
// loaded conversation are added without asking, and the list is checked against the
// daemon's newest batch on mount and on every new window. A click brings the message into view through the store's `jumpTo`, which reads
// its window first when it is not loaded.
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { useCoarseNow } from '../../hooks/useCoarseNow'
import { fetchPrompts, type PromptEntry } from '../../lib/conversations/api'
import { findKey } from '../../lib/conversations/find-memory'
import { userText, userUnitId } from '../../lib/conversations/find-units'
import { OWN_TEXT_SOURCES } from '../../lib/conversations/image-sniff'
import { requestJump } from '../../lib/conversations/jump-memory'
import { collapseSidebar, readSidebar, setSidebarList, setSidebarMarked, useSidebar } from '../../lib/conversations/sidebar-memory'
import type { SidebarContentProps } from '../../lib/conversations/sidebar-tabs'
import { isKnownItem, type Turn, type UserItem } from '../../lib/conversations/types'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { conversationKey, useConversationStore } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNewestLast } from './use-newest-last'
import { usePagedList, type PagedList } from './usePagedList'
import { OWN_RING, OWN_TINT, OWN_TINT_HOVER } from './UserBlock'

const BATCH = 100
/** Secondary text half-way to the person's purple: 4.5:1 or better on every theme's background. */
const TIME_TINT = 'text-[color:color-mix(in_srgb,var(--color-text-secondary)_50%,var(--color-purple-500))] group-hover:text-text-primary group-focus-visible:text-text-primary'
/** How many times the list was read again from the start, per pane and conversation (`paneKey + '\0' + binding`), outside the component
 *  as the list is (it outlives the tab). It is the list's key: a new number drops the rows and the request.
 *  shortcut: not emptied when the pane is released (one number per pane and conversation opened); move it into sidebar-memory if that matters. */
const restarts = new Map<string, number>()

/** The loaded turns' own messages that are newer than the list's first row and not in it, newest first. */
function newerThan(rows: PromptEntry[], turns: readonly Turn[]): PromptEntry[] {
  const top = rows[0]
  const have = new Set(rows.map((r) => r.id))
  const out: PromptEntry[] = []
  for (const turn of turns) {
    for (const it of turn.items) {
      if (!isKnownItem(it) || it.type !== 'user' || !OWN_TEXT_SOURCES.has(it.source) || have.has(it.id)) continue
      if (top && (turn.index - top.turn_index || it.index - top.item_index) < 0) continue
      out.push({ id: it.id, turn_index: turn.index, item_index: it.index, at: it.at, source: it.source as PromptEntry['source'], text: it.text })
    }
  }
  return out.reverse()
}

export function PromptsTab({ paneKey, binding, hostId, sessionId, narrow }: SidebarContentProps) {
  const t = useI18nStore((s) => s.t)
  const now = useCoarseNow()
  // The sidebar's content area is what scrolls.
  const [box, setBox] = useState<HTMLElement | null>(null)
  const attach = useCallback((node: HTMLElement | null) => setBox(node?.parentElement ?? null), [])
  const [gone, setGone] = useState<string | null>(null)
  const k = paneKey + '\0' + binding
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const listKey = String(restarts.get(k) ?? 0)
  useNewestLast(paneKey, binding, box)
  const list = usePagedList<PromptEntry>({
    paneKey, binding, tab: 'prompts', listKey, box, end: 'top',
    fetchPage: (cursor, signal) => fetchPrompts(hostId, sessionId, { cursor, limit: BATCH, signal }).then((p) => ({ items: p.prompts, cursor: p.cursor })),
  })
  const conv = conversationKey(hostId, sessionId)
  const turns = useConversationStore((s) => s.byKey[conv]?.doc.turns)
  const generation = useConversationStore((s) => s.byKey[conv]?.doc.generation)
  const detached = useConversationStore((s) => s.byKey[conv]?.doc.detached)

  const loaded = list !== undefined
  useLayoutEffect(() => {
    const cur = readSidebar(paneKey, binding).lists.prompts as PagedList<PromptEntry> | undefined
    if (!cur || !turns) return
    const fresh = newerThan(cur.items, turns)
    if (fresh.length) setSidebarList(paneKey, binding, 'prompts', { ...cur, items: [...fresh, ...cur.items] })
  }, [turns, loaded, paneKey, binding])

  // On mount and on every new window that reaches the newest turn (`generation`): what the daemon has that is newer than the list's
  // `first` (the newest the daemon answered, not the rows `newerThan` put on top) goes in above that row, under the rows only the window
  // has. The daemon's newest batch without that row, or a list without it (or with no `first`: its first batch was empty), is read again
  // from the start. An answer for another `rev` (the list was read again meanwhile) is dropped. A failure shows nothing and is not
  // retried: the next window checks again.
  useEffect(() => {
    const read = () => {
      const l = readSidebar(paneKey, binding).lists.prompts as PagedList<PromptEntry> | undefined
      return l?.key === listKey ? l : undefined
    }
    const rev = read()?.rev
    if (detached || rev === undefined) return
    const ac = new AbortController()
    fetchPrompts(hostId, sessionId, { limit: BATCH, signal: ac.signal }).then(({ prompts }) => {
      const cur = read()
      if (ac.signal.aborted || cur?.rev !== rev || !prompts.length) return
      const head = cur.first?.id
      const at = prompts.findIndex((r) => r.id === head)
      const p = cur.items.findIndex((r) => r.id === head)
      if (at < 0 || p < 0) { restarts.set(k, (restarts.get(k) ?? 0) + 1); redraw(); return }
      if (at === 0) return
      const fresh = prompts.slice(0, at)
      const ids = new Set(fresh.map((r) => r.id))
      setSidebarList(paneKey, binding, 'prompts', { ...cur, first: fresh[0], items: [...cur.items.slice(0, p).filter((r) => !ids.has(r.id)), ...fresh, ...cur.items.slice(p)] })
    }, () => {})
    return () => ac.abort()
  }, [generation, detached, hostId, sessionId, paneKey, binding, k, listKey])

  // Set in the effect too: StrictMode runs the cleanup once before the instance is really up.
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // Read when the jump answers: the width may be dragged while it is out.
  const narrowRef = useRef(narrow)
  useLayoutEffect(() => { narrowRef.current = narrow })
  const marked = useSidebar(paneKey, binding).marked
  const open = async (p: PromptEntry) => {
    setGone(null)
    // Another conversation in between drops the list, even if the pane is back on this one when the jump answers: the row is not its last one.
    const rev = () => (readSidebar(paneKey, binding).lists.prompts as PagedList<PromptEntry> | undefined)?.rev
    const asked = rev()
    const result = await useConversationStore.getState().jumpTo(hostId, sessionId, p.id)
    if (result === 'ok') {
      requestJump(findKey(paneKey, sessionId), { unitId: userUnitId(p.id), turnIndex: p.turn_index })
      if (rev() === asked) setSidebarMarked(paneKey, binding, p.id)
      // Only while the tab that asked is still the open one: the reader may have opened another, or this one again, while the jump was out.
      if (narrowRef.current && mounted.current && readSidebar(paneKey, binding).tab === 'prompts') collapseSidebar(paneKey, binding)
    } else if (result === 'item_not_found' || result === 'item_not_shown') setGone(p.id)
  }

  return (
    <div ref={attach}>
      <p className="px-3 py-2 text-center text-xs text-text-muted">{t(list?.done ? 'deck.history_start' : 'deck.paging')}</p>
      <ul className="divide-y divide-purple-500/30">
        {list && [...list.items].reverse().map((p) => (
          <li key={p.id} data-testid="prompt-row" data-row-id={p.id}>
            <button type="button" onClick={() => void open(p)} aria-current={marked === p.id || undefined}
              className={`group block w-full cursor-pointer rounded-md px-3 py-2 text-left ${marked === p.id ? `${OWN_TINT} ${OWN_RING} ring-inset` : OWN_TINT_HOVER}`}>
              <span className={`block text-xs ${marked === p.id ? 'text-text-primary' : TIME_TINT}`}>{formatHandoffTime(p.at, now)}</span>
              <span className="line-clamp-2 break-words text-sm text-text-primary">{userText({ source: p.source, text: p.text } as UserItem)}</span>
            </button>
            {gone === p.id && <p className="px-3 pb-2 text-xs text-text-muted">{t('panel.gone')}</p>}
          </li>
        ))}
      </ul>
    </div>
  )
}
