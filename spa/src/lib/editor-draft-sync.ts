// When an unsaved editor buffer is written to its draft box and when the draft goes away; spec 2026-12-21-editor-stop-bleeding §5.3.
import { useEditorStore, type EditorBuffer } from '../stores/useEditorStore'
import { useUndoToast } from '../stores/useUndoToast'
import { useI18nStore } from '../stores/useI18nStore'
import { leaderWindowId } from './profile/leader'
import { openDraftBox, type DraftBox, type EditorDraft } from './editor-drafts'

const QUIET_MS = 500
const MAX_WAIT_MS = 2000

let active: { box: DraftBox; flush: () => Promise<void>; cancel: (key: string) => void } | undefined

const wanted = (b: EditorBuffer | undefined): b is EditorBuffer => !!b && b.isDirty && !b.readOnly
const changed = (a: EditorBuffer, b: EditorBuffer) =>
  a.content !== b.content || a.savedContent !== b.savedContent || a.encoding !== b.encoding || a.lastStat !== b.lastStat

export function startEditorDrafts(box: DraftBox = openDraftBox(leaderWindowId())): () => void {
  const waiting = new Map<string, { first: number; timer: ReturnType<typeof setTimeout> }>()
  let told = false

  const write = (key: string): Promise<void> => {
    const b = useEditorStore.getState().buffers[key]
    if (!wanted(b)) return Promise.resolve()
    return box.put({ key, content: b.content, savedContent: b.savedContent, encoding: b.encoding, lastStat: b.lastStat }).catch(() => {
      if (told) return
      told = true
      useUndoToast.getState().show(useI18nStore.getState().t('editor.draft.failed'))
    })
  }
  const cancel = (key: string) => { clearTimeout(waiting.get(key)?.timer); waiting.delete(key) }
  const schedule = (key: string) => {
    const now = Date.now()
    const first = waiting.get(key)?.first ?? now
    cancel(key)
    const timer = setTimeout(() => { waiting.delete(key); void write(key) }, Math.min(QUIET_MS, first + MAX_WAIT_MS - now))
    waiting.set(key, { first, timer })
  }
  const flush = async () => {
    const keys = [...waiting.keys()]
    keys.forEach(cancel)
    await Promise.all(keys.map(write))
  }

  const unsubscribe = useEditorStore.subscribe((s, p) => {
    if (s.buffers === p.buffers) return
    for (const key of new Set([...Object.keys(s.buffers), ...Object.keys(p.buffers)])) {
      const now = s.buffers[key]
      const before = p.buffers[key]
      if (now === before) continue
      if (wanted(now)) {
        if (!wanted(before) || changed(before, now)) schedule(key)
      } else if (wanted(before) || waiting.has(key)) {
        cancel(key)
        // Called now, not from a timer: the box does its calls in order, so a put still on its way lands before this.
        box.remove(key).catch(() => {})
      }
    }
  })
  const onHide = () => { void flush() }
  window.addEventListener('pagehide', onHide)
  const me = { box, flush, cancel }
  active = me

  return () => {
    unsubscribe()
    window.removeEventListener('pagehide', onHide)
    waiting.forEach((w) => clearTimeout(w.timer))
    waiting.clear()
    box.close()
    if (active === me) active = undefined
  }
}

/** Synchronously undefined before start; a box that fails to answer counts as no draft. `accept` puts the draft on screen and says whether it did (see DraftBox.take). */
export function takeEditorDraft(key: string, accept: (draft: EditorDraft) => boolean): Promise<EditorDraft | undefined> | undefined {
  return active?.box.take(key, accept).catch(() => undefined)
}

/** The draft was found to be of no use at load time. */
export function dropEditorDraft(key: string): void {
  active?.box.remove(key).catch(() => {})
}

export function flushEditorDrafts(): Promise<void> {
  return active?.flush() ?? Promise.resolve()
}

/** Undefined before start (the caller then does what it did before drafts). Captures each dirty buffer as it is now. */
export function handOverEditorDrafts(keys: readonly string[]): Promise<void> | undefined {
  if (!active) return undefined
  const { box, cancel } = active
  const writes: Promise<void>[] = []
  for (const key of keys) {
    const b = useEditorStore.getState().buffers[key]
    if (!wanted(b)) continue
    cancel(key)
    writes.push(box.handOver({ key, content: b.content, savedContent: b.savedContent, encoding: b.encoding, lastStat: b.lastStat }))
  }
  return Promise.all(writes).then(() => undefined)
}

/** The hand-over did not lead to a move: each draft comes back to this window's own slot. */
export function takeBackEditorDrafts(keys: readonly string[]): void {
  for (const key of keys) active?.box.take(key, () => true).catch(() => {})
}
