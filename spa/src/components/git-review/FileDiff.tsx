// spa/src/components/git-review/FileDiff.tsx — the open file's diff under its row (spec §4.2): Monaco, side by side. Its height follows both
// editors' content, up to the panel's visible height minus one row; height and place are kept in changes-memory (the tab may unmount).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DiffOnMount } from '@monaco-editor/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { detectLanguage } from '../../lib/editor-language'
import { readChanges, sessionOfChangesKey, setDiffHeight, setDiffView, useChanges } from '../../lib/git-review/changes-memory'
import { DiffView } from '../editor/DiffView'
import { errorKey } from './error-text'
import { CommentList } from './CommentList'
import { useDiffComments } from './useDiffComments'

const ROW_PX = 28
const FIRST_PX = 240
// lineDecorationsWidth: room for the plus beside the line numbers, always there, so hovering does not move the text
const OPTIONS = { lineDecorationsWidth: 16, hideUnchangedRegions: { enabled: true }, renderSideBySideInlineBreakpoint: 560, useInlineViewWhenSpaceIsLimited: true, scrollBeyondLastLine: false, minimap: { enabled: false }, scrollbar: { alwaysConsumeMouseWheel: false } }

export function FileDiff({ memoryKey, path }: { memoryKey: string; path: string }) {
  const t = useI18nStore((s) => s.t)
  const s = useChanges(memoryKey)
  const file = s?.file
  const sid = sessionOfChangesKey(memoryKey)
  const mine = useReviewCommentsStore((c) => c.byConversation[sid]?.comments)
  // Without a text to draw them in (binary, too large, not readable) every comment of the file is listed here, by its saved line
  const canAdd = s?.status?.files.find((f) => f.path === path)?.status !== 'deleted'
  const here = useMemo(() => (mine ?? []).filter((c) => c.path === path), [mine, path])
  return (
    <div data-testid="file-diff" className="border-y border-border-subtle">
      {s?.fileError && <div className="px-2 py-1 text-xs text-status-error-text">{t(errorKey(s.fileError))}</div>}
      {file && (file.kind === 'text'
        ? <TextDiff key={String(canAdd)} memoryKey={memoryKey} path={path} language={detectLanguage(path)} original={file.original ?? ''} modified={file.modified ?? ''}
          canAdd={canAdd} />
        : <div className="px-2 py-1 text-xs text-text-muted">{t(`changes.kind.${file.kind}`)}</div>)}
      {(!file ? s?.fileError !== undefined : file.kind !== 'text') && here.length > 0 && <CommentList sid={sid} comments={here} />}
    </div>
  )
}

/** Its own component: the editor's listeners go with it when the file stops being text, or is deleted or back while open (its key). */
function TextDiff({ memoryKey, path, language, original, modified, canAdd }: { memoryKey: string; path: string; language: string; original: string; modified: string; canAdd: boolean }) {
  const sid = sessionOfChangesKey(memoryKey)
  const comments = useDiffComments({ sid, path, modified, canAdd })
  const box = useRef<HTMLDivElement>(null)
  const stop = useRef<(() => void) | null>(null)
  const [height, setHeight] = useState(() => readChanges(memoryKey)?.diffHeight ?? FIRST_PX)
  // The diff, folding and wrapping settle after the text is set, and setting it can move the scroll. So the place is taken before (a layout
  // effect runs before the editor gets the new text), nothing is remembered until that text's first diff is in, and then the place goes back.
  const settled = useRef(false)
  const keepPlace = useRef<() => void>(() => {})
  useLayoutEffect(() => { keepPlace.current(); settled.current = false }, [original, modified])
  useEffect(() => () => stop.current?.(), [])

  const onMount: DiffOnMount = (ed) => {
    stop.current?.()
    const orig = ed.getOriginalEditor()
    const mod = ed.getModifiedEditor()
    const viewport = box.current?.closest<HTMLElement>('[data-diff-viewport]') ?? null
    // Equal values are not set: the editor's own resize must not come back as another round. Before the diff is in nothing is folded,
    // so the height is the whole file's: not measured, or the panel jumps and forgets the height it had.
    const measure = () => {
      if (!settled.current) return
      const room = Math.max((viewport?.clientHeight ?? window.innerHeight) - ROW_PX, ROW_PX)
      const h = Math.min(Math.max(orig.getContentHeight(), mod.getContentHeight()), room)
      setHeight((cur) => (cur === h ? cur : h))
      setDiffHeight(memoryKey, h)
    }
    const subs = [
      orig.onDidContentSizeChange(measure),
      mod.onDidContentSizeChange(measure),
      ed.onDidUpdateDiff(() => {
        // the cards' zones go in and are measured before the height is, and the height before the place goes back
        comments.place()
        const first = !settled.current
        settled.current = true
        measure()
        const place = readChanges(memoryKey)?.diffView
        if (first && place) mod.restoreViewState(place)
      }),
    ]
    const detachComments = comments.attach(mod)
    keepPlace.current = () => { if (settled.current) setDiffView(memoryKey, path, mod.saveViewState()) }
    const ro = viewport && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (viewport) ro?.observe(viewport)
    stop.current = () => {
      stop.current = null
      keepPlace.current()
      keepPlace.current = () => {}
      detachComments() // the zones first, then the texts
      subs.forEach((d) => d.dispose())
      ro?.disconnect()
      // The wrapper frees the texts while the editor still holds them, which Monaco reports as an uncaught error. This runs before it.
      const texts = ed.getModel()
      ed.setModel(null)
      texts?.original.dispose()
      texts?.modified.dispose()
    }
  }

  return (
    <>
      {comments.lost.length > 0 && <CommentList sid={sid} comments={comments.lost} />}
      <div ref={box} style={{ height }}><DiffView original={original} modified={modified} language={language} onMount={onMount} options={OPTIONS} />{comments.portals}</div>
    </>
  )
}
