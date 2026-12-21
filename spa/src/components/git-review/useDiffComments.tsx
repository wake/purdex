// spa/src/components/git-review/useDiffComments.tsx — the inline comments inside the modified side of a diff (spec §5.1): one Monaco view zone
// per commented line with the cards drawn into it, the plus in the line-decoration column, and "add comment" in the context menu.
// It does not subscribe to the diff's update event: TextDiff does, and calls `place` first, so zones, heights and the restored place come in one order.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { editor } from 'monaco-editor'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore, type ReviewComment } from '../../stores/useReviewCommentsStore'
import { placeComments } from '../../lib/git-review/comment-place'
import { CommentCard } from './CommentCard'

type Ed = editor.IStandaloneCodeEditor
interface Zone { id: string; line: number; spec: editor.IViewZone; dom: HTMLElement; inner: HTMLElement; h: number }

/** The editor handles these around its zones (it takes the focus, moves the cursor, runs key bindings): none of them is meant for a card. */
const STOP = ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown', 'pointerup']
const ADD_CLASS = 'review-add-line'

interface Args {
  sid: string
  path: string
  modified: string
  /** False for a deleted file: there is no modified side to leave a comment on. */
  canAdd: boolean
}

export function useDiffComments({ sid, path, modified, canAdd }: Args) {
  const all = useReviewCommentsStore((s) => s.byConversation[sid]?.comments)
  const { at, lost } = useMemo(() => placeComments((all ?? []).filter((c) => c.path === path), modified), [all, path, modified])
  const [shown, setShown] = useState<Zone[]>([])
  const ed = useRef<Ed | null>(null)
  const zones = useRef(new Map<number, Zone>())
  const latest = useRef({ at, modified })
  const placedFor = useRef<string | null>(null)
  /** The line of a card the reader just asked for: scrolled into view once its zone has a height. Not for a place restored or a card that was there. */
  const reveal = useRef<number | null>(null)
  const ro = useRef<ResizeObserver | null>(null)
  useLayoutEffect(() => { latest.current = { at, modified } })

  const fit = (z: Zone) => {
    const e = ed.current
    if (!e) return
    // the zone sits in the scrolling content: as wide as the text area, and held in place against the horizontal scroll
    z.inner.style.width = `${e.getLayoutInfo().contentWidth}px`
    z.inner.style.transform = `translateX(${e.getScrollLeft()}px)`
  }

  /** Zones for exactly the lines that have comments. True when that set changed. */
  const reconcile = (): boolean => {
    const e = ed.current
    if (!e) return false
    const want = latest.current.at
    let changed = false
    e.changeViewZones((acc) => {
      for (const [line, z] of zones.current) {
        if (want.has(line)) continue
        acc.removeZone(z.id); ro.current?.unobserve(z.inner); z.dom.remove(); zones.current.delete(line); changed = true
      }
      for (const line of want.keys()) {
        if (zones.current.has(line)) continue
        const dom = document.createElement('div')
        const inner = document.createElement('div')
        dom.setAttribute('data-review-zone', '')
        dom.style.zIndex = '10' // zones sit under the text layer by default, where a click does not land
        dom.appendChild(inner)
        for (const ev of STOP) dom.addEventListener(ev, (x) => x.stopPropagation())
        const spec: editor.IViewZone = { afterLineNumber: line, heightInPx: 0, domNode: dom, showInHiddenAreas: true, suppressMouseDown: true }
        const z: Zone = { id: acc.addZone(spec), line, spec, dom, inner, h: 0 }
        fit(z)
        ro.current?.observe(inner)
        zones.current.set(line, z)
        changed = true
      }
    })
    return changed
  }
  /** Monaco keeps a zone display:none when it is new and whenever it is out of view: shown for the read, put back as it was. 0 = not measurable (the tab is hidden): ignored. */
  const heightOf = (z: Zone): number => {
    const was = z.dom.style.display
    if (was === 'none') z.dom.style.display = 'block'
    const h = z.inner.offsetHeight
    z.dom.style.display = was
    return h
  }
  const snapshot = (): Zone[] => [...zones.current.values()]

  /** Gives each zone the height its cards have. Layout-time reads: a card that wraps its text makes the zone taller at once. */
  const syncHeights = () => {
    const e = ed.current
    if (!e) return
    const dirty: Array<[Zone, number]> = []
    for (const z of snapshot()) {
      const h = heightOf(z)
      if (h > 0 && h !== z.h) dirty.push([z, h])
    }
    if (dirty.length === 0) return
    e.changeViewZones((acc) => { for (const [z, h] of dirty) { z.h = h; z.spec.heightInPx = h; acc.layoutZone(z.id) } })
  }
  const revealNew = () => {
    const e = ed.current
    const line = reveal.current
    reveal.current = null
    const z = line === null ? undefined : zones.current.get(line)
    if (!e || !z || z.h === 0) return
    const bottom = e.getBottomForLineNumber(z.line) + z.h
    const over = bottom - (e.getScrollTop() + e.getLayoutInfo().height)
    if (over > 0) e.setScrollTop(e.getScrollTop() + over)
  }
  const syncRef = useRef(syncHeights)
  useLayoutEffect(() => { syncRef.current = syncHeights })

  // A card opened, saved or deleted. A new text for the file is not handled here: the editor has not got it yet, and `place` follows its diff.
  useLayoutEffect(() => {
    if (!ed.current || placedFor.current !== modified) return
    const changed = reconcile()
    if (changed) setShown(snapshot())
    syncHeights()
    if (!changed) revealNew()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconcile and syncHeights read refs only
  }, [at])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reads refs only
  useLayoutEffect(() => { syncHeights(); revealNew() }, [shown])

  /** TextDiff calls it first in the diff's update: the zones for the text it has now, the cards drawn at once (flushSync) so their heights can be read. */
  const place = useCallback(() => {
    if (!ed.current) return
    placedFor.current = latest.current.modified
    reconcile()
    flushSync(() => setShown(snapshot()))
    syncHeights()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs only
  }, [])

  const attach = useCallback((mod: Ed): (() => void) => {
    ed.current = mod
    const t = useI18nStore.getState().t
    const store = useReviewCommentsStore.getState
    const addAt = (line: number | undefined) => {
      if (!line) return
      const text = latest.current.modified.split(/\r?\n/)[line - 1]
      if (text === undefined) return
      reveal.current = line
      store().open(sid, path, line, text)
    }
    const fitAll = () => zones.current.forEach(fit)
    const subs: Array<{ dispose(): void }> = [mod.onDidScrollChange(fitAll), mod.onDidLayoutChange(fitAll)]
    if (typeof ResizeObserver !== 'undefined') ro.current = new ResizeObserver(() => syncRef.current())
    const deco = mod.createDecorationsCollection([])
    if (canAdd && sid) {
      let hot = 0
      const mark = (line: number) => {
        if (line === hot) return
        hot = line
        deco.set(line ? [{ range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 }, options: { linesDecorationsClassName: ADD_CLASS } }] : [])
      }
      subs.push(
        mod.onMouseMove((e) => mark((e.target.element as HTMLElement | null)?.closest?.('[data-review-zone]') ? 0 : (e.target.position?.lineNumber ?? 0))),
        mod.onMouseLeave(() => mark(0)),
        mod.onMouseDown((e) => { if ((e.target.element as HTMLElement | null)?.classList?.contains(ADD_CLASS)) addAt(e.target.position?.lineNumber) }),
        mod.addAction({ id: 'purdex.review.addComment', label: t('changes.comment.add'), contextMenuGroupId: 'navigation', contextMenuOrder: 0, run: (x) => addAt(x.getPosition()?.lineNumber) }),
      )
    }
    return () => {
      subs.forEach((d) => d.dispose())
      deco.clear()
      mod.changeViewZones((acc) => { for (const z of zones.current.values()) { acc.removeZone(z.id); ro.current?.unobserve(z.inner); z.dom.remove() } })
      ro.current = null
      zones.current.clear()
      ed.current = null
      placedFor.current = null
    }
  }, [sid, path, canAdd])

  const portals = shown.map((z) => createPortal(
    <div className="space-y-1 py-1">
      {(at.get(z.line) ?? []).map((c: ReviewComment) => <CommentCard key={c.id} sid={sid} comment={c} line={z.line} onDone={() => ed.current?.focus()} />)}
    </div>,
    z.inner, z.id,
  ))
  return { attach, place, portals, lost }
}
