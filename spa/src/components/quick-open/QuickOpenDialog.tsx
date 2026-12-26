import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { fsListFiles } from '../../lib/file-open/fs-search'
import { openFileAsBufferDirect } from '../../lib/register-modules/file-open-bootstrap'
import { rankFiles } from '../../lib/quick-open/fuzzy'
import { useQuickOpenStore, filesCache, filesCacheKey, type QuickOpenTarget, type FilesCacheEntry } from '../../lib/quick-open/quick-open-store'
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
  const [query, setQuery] = useState('')
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Focus the input on open and give focus back to what had it.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    inputRef.current?.focus()
    return () => { if (prev?.isConnected) prev.focus() }
  }, [])

  useEffect(() => {
    if (!supported) return
    const ac = new AbortController()
    fsListFiles(target.hostId, target.sessionCode, ac.signal)
      .then((res) => { filesCache.set(key, res); setList(res) })
      .catch(() => { if (!ac.signal.aborted) setError(true) })
    return () => ac.abort()
  }, [supported, target.hostId, target.sessionCode, key, attempt])

  // Ranking a big list is slow; let typing stay urgent and the list catch up.
  const deferredQuery = useDeferredValue(query)
  const ranked = useMemo(() => rankFiles(list?.files ?? [], deferredQuery), [list, deferredQuery])

  // The list can shrink under the selection (refresh); -1 means nothing to select.
  const cur = Math.min(sel, ranked.length - 1)

  const openAt = (i: number) => {
    const hit = ranked[i]
    if (!hit || !list) return
    const name = hit.path.slice(hit.path.lastIndexOf('/') + 1)
    const dot = name.lastIndexOf('.')
    close()
    openFileAsBufferDirect(
      { name, path: join(list.root, hit.path), extension: dot > 0 ? name.slice(dot + 1) : '', size: 0, isDirectory: false },
      { type: 'daemon', hostId: target.hostId },
      { hostId: target.hostId, cwd: list.root, sessionCode: target.sessionCode, sourceWorkspaceId: target.sourceWorkspaceId },
    )
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel(Math.max(0, Math.min(cur + 1, ranked.length - 1))) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(Math.max(cur - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); openAt(cur) }
  }

  const note = !supported ? t('quick_open.unsupported')
    : error ? null
    : !list ? t('quick_open.loading')
    : null

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh]" onClick={close} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <div role="dialog" aria-modal="true" aria-label={t('quick_open.title')} className="w-[560px] max-w-[90vw] rounded-lg border border-border-default bg-surface-primary shadow-lg text-sm" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded="true"
          aria-controls="quick-open-list"
          aria-activedescendant={cur >= 0 ? `quick-open-opt-${cur}` : undefined}
          aria-label={t('quick_open.title')}
          placeholder={t('quick_open.title')}
          value={query}
          disabled={!supported}
          onChange={(e) => { setQuery(e.target.value); setSel(0) }}
          className="w-full bg-transparent px-3 py-2 outline-none border-b border-border-subtle text-text-primary"
        />
        {note && <div className="px-3 py-2 text-text-muted">{note}</div>}
        {error && (
          <div className="px-3 py-2 flex items-center gap-2 text-text-muted">
            <span className="truncate">{t('quick_open.failed')}</span>
            <button type="button" className="underline" onClick={() => { setError(false); setAttempt((n) => n + 1) }}>{t('quick_open.retry')}</button>
          </div>
        )}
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
        {list?.truncated && (
          <div className="px-3 py-1 border-t border-border-subtle text-xs text-text-muted">
            {list.files.length >= FILES_CAP ? t('quick_open.capped', { count: FILES_CAP }) : t('quick_open.incomplete')}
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
