// Find in page for a browser pane. Main searches the view and counts; the bar only says what to look for. It never searches on mount:
// a tab switch keeps main's search, and a view rebuilt after a discard starts over when asked.
import { useState } from 'react'
import { FindBarFrame } from './FindBarFrame'
import { closeFind, findKey, patchFind, useFindState } from '../lib/conversations/find-memory'
import { useI18nStore } from '../stores/useI18nStore'
import type { BrowserViewState } from '../hooks/useBrowserViewState'

interface BrowserFindBarProps {
  paneId: string
  result: BrowserViewState['find']
  isFocusTarget: boolean
}

export function BrowserFindBar({ paneId, result, isFocusTarget }: BrowserFindBarProps) {
  const t = useI18nStore((s) => s.t)
  const key = findKey(paneId, 'browser')
  const { open, query, focus } = useFindState(key)
  // A bar that was open already when the tab came back takes the focus only in the tab's focus pane; the next Cmd-F takes it in any.
  const [held, setHeld] = useState(open && !isFocusTarget ? focus : null)
  if (!open && held !== null) setHeld(null) // closed: the count starts over
  if (!open) return null

  const search = (text: string, forward: boolean) => window.electronAPI?.browserViewFind?.(paneId, text, forward)
  const count = !query || !result ? ''
    : result.matches === 0 ? t('room.search.none')
    : t('room.search.count', { current: result.active, total: result.matches })

  return (
    <FindBarFrame
      query={query}
      focus={focus}
      autoFocus={focus !== held}
      placeholder={t('browser.find_placeholder')}
      maxLength={1000} // main refuses a longer text (browser-view-ipc.ts MAX_FIND_LENGTH)
      count={count}
      // No result yet (a rebuilt view) still steps: that is what starts the search.
      canStep={query !== '' && result?.matches !== 0}
      onQueryChange={(value) => {
        patchFind(key, { query: value })
        search(value, true)
      }}
      onStep={(delta) => { if (query) search(query, delta === 1) }}
      onClose={() => {
        closeFind(key)
        window.electronAPI?.browserViewFindClose?.(paneId)
      }}
    />
  )
}
