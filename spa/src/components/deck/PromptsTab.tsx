// spa/src/components/deck/PromptsTab.tsx — the sidebar's "my messages" (spec §4.3): the person's own messages, newest first, read in
// batches from the daemon; newer ones of the loaded conversation are added on top without asking. A click brings the message into view,
// asking for its window first when it is not loaded.
import { useCallback, useLayoutEffect, useState } from 'react'
import { useCoarseNow } from '../../hooks/useCoarseNow'
import { fetchPrompts, type PromptEntry } from '../../lib/conversations/api'
import { findKey } from '../../lib/conversations/find-memory'
import { userText, userUnitId } from '../../lib/conversations/find-units'
import { OWN_TEXT_SOURCES } from '../../lib/conversations/image-sniff'
import { lastJumpSeq, requestJump } from '../../lib/conversations/jump-memory'
import { collapseSidebar, readSidebar, setSidebarList } from '../../lib/conversations/sidebar-memory'
import type { SidebarContentProps } from '../../lib/conversations/sidebar-tabs'
import { isKnownItem, type Turn, type UserItem } from '../../lib/conversations/types'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { conversationKey, useConversationStore } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { usePagedList, type PagedList } from './usePagedList'

const BATCH = 100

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
  const list = usePagedList<PromptEntry>({
    paneKey, binding, tab: 'prompts', listKey: '', box,
    fetchPage: (cursor, signal) => fetchPrompts(hostId, sessionId, { cursor, limit: BATCH, signal }).then((p) => ({ items: p.prompts, cursor: p.cursor })),
  })
  const turns = useConversationStore((s) => s.byKey[conversationKey(hostId, sessionId)]?.doc.turns)

  const loaded = list !== undefined
  useLayoutEffect(() => {
    const cur = readSidebar(paneKey, binding).lists.prompts as PagedList<PromptEntry> | undefined
    if (!cur || !turns) return
    const fresh = newerThan(cur.items, turns)
    if (fresh.length) setSidebarList(paneKey, binding, 'prompts', { ...cur, items: [...fresh, ...cur.items] })
  }, [turns, loaded, paneKey, binding])

  const open = async (p: PromptEntry) => {
    setGone(null)
    const key = findKey(paneKey, sessionId)
    const go = () => {
      requestJump(key, { unitId: userUnitId(p.id), turnIndex: p.turn_index })
      if (narrow) collapseSidebar(paneKey, binding)
    }
    const store = useConversationStore.getState()
    if (store.byKey[conversationKey(hostId, sessionId)]?.doc.turns.some((tn) => tn.items.some((i) => i.id === p.id))) { go(); return }
    const before = lastJumpSeq(key)
    const result = await store.jumpTo(hostId, sessionId, p.id)
    // A loaded row clicked while this window was being read has already jumped: that later click wins.
    if (result === 'ok' && lastJumpSeq(key) === before) go()
    else if (result === 'item_not_found' || result === 'item_not_shown') setGone(p.id)
  }

  return (
    <div ref={attach}>
      <ul>
        {list?.items.map((p) => (
          <li key={p.id} data-testid="prompt-row">
            <button type="button" onClick={() => void open(p)} className="block w-full cursor-pointer px-3 py-2 text-left hover:bg-surface-hover">
              <span className="block text-xs text-text-muted">{formatHandoffTime(p.at, now)}</span>
              <span className="line-clamp-2 break-words text-sm text-text-primary">{userText({ source: p.source, text: p.text } as UserItem)}</span>
            </button>
            {gone === p.id && <p className="px-3 pb-2 text-xs text-text-muted">{t('panel.gone')}</p>}
          </li>
        ))}
      </ul>
      <p className="px-3 py-2 text-center text-xs text-text-muted">{t(list?.done ? 'deck.history_start' : 'deck.paging')}</p>
    </div>
  )
}
