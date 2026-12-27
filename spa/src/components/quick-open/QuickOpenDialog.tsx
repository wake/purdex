import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { fsListFiles } from '../../lib/file-open/fs-search'
import { ContentResults } from './ContentResults'
import { useContentSearch, CONTENT_CAP } from '../../lib/quick-open/use-content-search'
import { openFileAsBufferDirect } from '../../lib/register-modules/file-open-bootstrap'
import { rankFiles } from '../../lib/quick-open/fuzzy'
import { useQuickOpenStore, contentMemory, filesCache, filesCacheKey, type QuickOpenTarget, type FilesCacheEntry } from '../../lib/quick-open/quick-open-store'
import { useNexHostStore, selectFsSearchV2 } from '../../stores/useNexHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { join } from '../../lib/storage-paths'

/** The daemon's default `maxResults` for `mode: "files"`; the request sends none, so reaching it means the cap was hit. */
const FILES_CAP = 20000

function Highlighted({ path, hits }: { path: string; hits: number[] }) {
  const set = new Set(hits)
  let at = 0 // hits are UTF-16 offsets; Array.from walks code points
  return <>{Array.from(path).map((ch) => {
    const start = at
    at += ch.length
    return set.has(start) ? <b key={start} className="text-text-primary">{ch}</b> : ch
  })}</>
}

function OpenDialog({ target }: { target: QuickOpenTarget }) {
  const t = useI18nStore((s) => s.t)
  const close = useQuickOpenStore((s) => s.close)
  const supported = useNexHostStore(selectFsSearchV2(target.hostId))
  const key = filesCacheKey(target.hostId, target.sessionCode)
  const [list, setList] = useState<FilesCacheEntry | undefined>(() => filesCache.get(key))
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [mode, setMode] = useState(target.mode)
  const [query, setQuery] = useState(() => target.mode === 'content' ? contentMemory.get(key)?.query ?? '' : '')
  const [caseSensitive, setCaseSensitive] = useState(() => contentMemory.get(key)?.caseSensitive ?? false)
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Focus the input on open and give focus back to what had it.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    inputRef.current?.focus()
    return () => { if (prev?.isConnected) prev.focus() }
  }, [])

  useEffect(() => {
    if (!supported || mode !== 'files') return
    const ac = new AbortController()
    fsListFiles(target.hostId, target.sessionCode, ac.signal)
      .then((res) => { filesCache.set(key, res); setList(res) })
      .catch(() => { if (!ac.signal.aborted) setError(true) })
    return () => ac.abort()
  }, [supported, mode, target.hostId, target.sessionCode, key, attempt])

  // Ranking a big list is slow; let typing stay urgent and the list catch up.
  const deferredQuery = useDeferredValue(query)
  const ranked = useMemo(() => rankFiles(list?.files ?? [], deferredQuery), [list, deferredQuery])

  const content = useContentSearch(target.hostId, target.sessionCode, supported && mode === 'content', query, caseSensitive)
  const hits = content.result?.matches ?? []
  const count = mode === 'files' ? ranked.length : hits.length

  // The list can shrink under the selection (refresh); -1 means nothing to select.
  const cur = Math.min(sel, count - 1)

  const openAt = (i: number) => {
    const root = mode === 'files' ? list?.root : content.result?.root
    const path = mode === 'files' ? ranked[i]?.path : hits[i]?.path
    if (root === undefined || path === undefined) return
    const name = path.slice(path.lastIndexOf('/') + 1)
    const dot = name.lastIndexOf('.')
    const at = mode === 'content' ? { line: hits[i].line, column: hits[i].column } : {}
    close()
    openFileAsBufferDirect(
      { name, path: join(root, path), extension: dot > 0 ? name.slice(dot + 1) : '', size: 0, isDirectory: false, ...at },
      { type: 'daemon', hostId: target.hostId },
      { hostId: target.hostId, cwd: root, sessionCode: target.sessionCode, sourceWorkspaceId: target.sourceWorkspaceId },
    )
  }

  const switchMode = () => { setMode((m) => (m === 'files' ? 'content' : 'files')); setSel(0) }

  // ARIA tabs: arrows/Home/End select and focus a tab. Tab (anywhere in the dialog) toggles the mode and returns to the input.
  const onTabKey = (e: React.KeyboardEvent) => {
    const to = e.key === 'ArrowLeft' || e.key === 'Home' ? 'files' : e.key === 'ArrowRight' || e.key === 'End' ? 'content' : null
    if (!to) return
    e.preventDefault()
    if (mode !== to) { setMode(to); setSel(0) }
    document.getElementById(`quick-open-tab-${to}`)?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (mode === 'content' && e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyC') { e.preventDefault(); if (!e.repeat) setCaseSensitive((v) => !v) } // held down: one toggle
    else if (e.key === 'Tab') { e.preventDefault(); switchMode(); inputRef.current?.focus() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel(Math.max(0, Math.min(cur + 1, count - 1))) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(Math.max(cur - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); openAt(cur) }
  }

  const failed = mode === 'files' ? error : content.error
  const note = !supported ? t('quick_open.unsupported')
    : failed ? null
    : mode === 'files' ? (!list ? t('quick_open.loading') : null)
    : content.loading && !content.result ? t('quick_open.loading')
    : null
  const truncated = mode === 'files' ? list?.truncated : content.result?.truncated
  const capped = mode === 'files' ? (list?.files.length ?? 0) >= FILES_CAP : hits.length >= CONTENT_CAP

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh]" onClick={close} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <div role="dialog" aria-modal="true" aria-label={t('quick_open.title')} className="w-[560px] max-w-[90vw] rounded-lg border border-border-default bg-surface-primary shadow-lg text-sm" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div role="tablist" className="flex items-center gap-1 px-2 pt-2">
          {(['files', 'content'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              id={`quick-open-tab-${m}`}
              aria-controls="quick-open-panel"
              tabIndex={mode === m ? 0 : -1}
              aria-selected={mode === m}
              aria-keyshortcuts={mode === m ? undefined : 'Tab'}
              onKeyDown={onTabKey}
              onClick={() => { if (mode !== m) switchMode(); inputRef.current?.focus() }}
              className={`px-2 py-0.5 rounded text-xs ${mode === m ? 'bg-surface-hover text-text-primary' : 'text-text-muted'}`}
            >
              {t(`quick_open.mode_${m}`)}
            </button>
          ))}
          {mode === 'content' && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('quick_open.match_case')}
              title={t('quick_open.match_case_title')}
              aria-pressed={caseSensitive}
              aria-keyshortcuts="Alt+Meta+C"
              onClick={() => { setCaseSensitive((v) => !v); inputRef.current?.focus() }}
              className={`ml-auto px-1.5 py-0.5 rounded text-xs ${caseSensitive ? 'bg-surface-hover text-text-primary' : 'text-text-muted'}`}
            >
              Aa
            </button>
          )}
        </div>
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded="true"
          aria-controls="quick-open-list"
          aria-activedescendant={cur >= 0 ? `quick-open-opt-${cur}` : undefined}
          aria-label={t('quick_open.title')}
          placeholder={mode === 'files' ? t('quick_open.title') : t('quick_open.content_placeholder')}
          value={query}
          disabled={!supported}
          onChange={(e) => { setQuery(e.target.value); setSel(0) }}
          className="w-full bg-transparent px-3 py-2 outline-none border-b border-border-subtle text-text-primary"
        />
        {note && <div className="px-3 py-2 text-text-muted">{note}</div>}
        {failed && (
          <div className="px-3 py-2 flex items-center gap-2 text-text-muted">
            <span className="truncate">{mode === 'files' ? t('quick_open.failed') : t('quick_open.search_failed')}</span>
            <button type="button" className="underline" onClick={mode === 'files' ? () => { setError(false); setAttempt((n) => n + 1) } : content.retry}>{t('quick_open.retry')}</button>
          </div>
        )}
        <div id="quick-open-panel" role="tabpanel" aria-labelledby={`quick-open-tab-${mode}`}>
        {mode === 'content' && content.result ? (
          <ContentResults result={content.result} query={query} caseSensitive={caseSensitive} cur={cur} onHover={setSel} onOpen={openAt} />
        ) : mode === 'files' && (
        <ul id="quick-open-list" role="listbox" className="max-h-[50vh] overflow-y-auto">
          {ranked.map((r, i) => (
            <li
              key={r.path}
              id={`quick-open-opt-${i}`}
              role="option"
              aria-selected={i === cur}
              ref={(el) => { if (i === cur) el?.scrollIntoView?.({ block: 'nearest' }) }}
              onMouseMove={() => setSel(i)}
              onClick={() => openAt(i)}
              className={`px-3 py-1 truncate cursor-pointer text-text-muted ${i === cur ? 'bg-surface-hover' : ''}`}
            >
              <Highlighted path={r.path} hits={r.hits} />
            </li>
          ))}
        </ul>
        )}
        </div>
        {truncated && (
          <div className="px-3 py-1 border-t border-border-subtle text-xs text-text-muted">
            {capped ? t('quick_open.capped', { count: mode === 'files' ? FILES_CAP : CONTENT_CAP }) : t('quick_open.incomplete')}
          </div>
        )}
      </div>
    </div>
  )
}

export function QuickOpenDialog() {
  const target = useQuickOpenStore((s) => s.target)
  if (!target) return null
  // Keyed so a new target starts with fresh query and selection.
  return <OpenDialog key={`${target.hostId}:${target.sessionCode}`} target={target} />
}
