// spa/src/components/git-review/FileDiff.tsx — the open file's diff under its row (spec §4.2): Monaco, side by side. Its height follows both
// editors' content, up to the panel's visible height minus one row; height and scroll are kept in changes-memory (the tab may unmount).
import { useEffect, useRef, useState } from 'react'
import type { DiffOnMount } from '@monaco-editor/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { detectLanguage } from '../../lib/editor-language'
import { readChanges, setDiffHeight, setDiffScroll, useChanges } from '../../lib/git-review/changes-memory'
import { DiffView } from '../editor/DiffView'
import { errorKey } from './error-text'

const ROW_PX = 28
const FIRST_PX = 240
const OPTIONS = { hideUnchangedRegions: { enabled: true }, renderSideBySideInlineBreakpoint: 560, useInlineViewWhenSpaceIsLimited: true, scrollBeyondLastLine: false, minimap: { enabled: false }, scrollbar: { alwaysConsumeMouseWheel: false } }

export function FileDiff({ memoryKey, path }: { memoryKey: string; path: string }) {
  const t = useI18nStore((s) => s.t)
  const s = useChanges(memoryKey)
  const box = useRef<HTMLDivElement>(null)
  const stop = useRef<(() => void) | null>(null)
  const [height, setHeight] = useState(() => readChanges(memoryKey)?.diffHeight ?? FIRST_PX)
  useEffect(() => () => stop.current?.(), [])

  const onMount: DiffOnMount = (ed) => {
    stop.current?.()
    const orig = ed.getOriginalEditor()
    const mod = ed.getModifiedEditor()
    const viewport = box.current?.closest<HTMLElement>('[data-diff-viewport]') ?? null
    // Equal values are not set: the editor's own resize must not come back as another round.
    const measure = () => {
      const room = Math.max((viewport?.clientHeight ?? window.innerHeight) - ROW_PX, ROW_PX)
      const h = Math.min(Math.max(orig.getContentHeight(), mod.getContentHeight()), room)
      setHeight((cur) => (cur === h ? cur : h))
      setDiffHeight(memoryKey, h)
    }
    // The diff, folding and wrapping settle after mount: the scroll goes back only once the first diff is in.
    let restored = false
    const subs = [
      orig.onDidContentSizeChange(measure),
      mod.onDidContentSizeChange(measure),
      ed.onDidUpdateDiff(() => {
        if (!restored) { restored = true; const top = readChanges(memoryKey)?.diffScrollTop; if (top) mod.setScrollTop(top) }
        measure()
      }),
      mod.onDidScrollChange((e) => { if (restored && e.scrollTopChanged) setDiffScroll(memoryKey, e.scrollTop) }),
    ]
    const ro = viewport && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (viewport) ro?.observe(viewport)
    stop.current = () => { subs.forEach((d) => d.dispose()); ro?.disconnect(); stop.current = null }
  }

  const file = s?.file
  return (
    <div ref={box} data-testid="file-diff" className="border-y border-border-subtle">
      {s?.fileError && <div className="px-2 py-1 text-xs text-status-error-text">{t(errorKey(s.fileError))}</div>}
      {file && (file.kind === 'text'
        ? <div style={{ height }}><DiffView original={file.original ?? ''} modified={file.modified ?? ''} language={detectLanguage(path)} onMount={onMount} options={OPTIONS} /></div>
        : <div className="px-2 py-1 text-xs text-text-muted">{t(`changes.kind.${file.kind}`)}</div>)}
    </div>
  )
}
