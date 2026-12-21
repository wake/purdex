import { useTabStore } from '../stores/useTabStore'
import { useEditorStore } from '../stores/useEditorStore'
import { useI18nStore } from '../stores/useI18nStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { WATCH_WORKSPACE_ID } from './watch/ids'
import { selectedGroupRange } from './task-groups/range'
import { destroyBrowserViewIfNeeded } from './browser-cleanup'
import { scanPaneTree, applyLayoutPattern, collectLeaves, countLeaves } from './pane-tree'
import type { LayoutPattern, PaneContent, Tab } from '../types/tab'
import { bufferKey } from './editor-buffer-key'
import { handOverEditorDrafts, takeBackEditorDrafts } from './editor-draft-sync'

/**
 * In the task-group view the tab shown after a close comes from the selected group's range (task groups spec §6.2), whichever control closed it (every close goes through here); the watcher area keeps the workspace rule.
 * `opts.scope` overrides the range (a caller that already knows it).
 */
export function closeTab(tabId: string, opts?: { skipHistory?: boolean; scope?: readonly string[] }): void {
  const tab = useTabStore.getState().tabs[tabId]
  if (!tab || tab.locked) return

  const paneIds = new Set(collectLeaves(tab.layout).map((p) => p.id))
  const lost = confirmDiscard(paneIds)
  if (!lost) return

  removeTab(tab, opts)
  discardUnreferenced(lost)
}

function removeTab(tab: Tab, opts?: { skipHistory?: boolean; scope?: readonly string[] }): void {
  destroyBrowserViewIfNeeded(tab)
  const scope = opts?.scope ?? (useWorkspaceStore.getState().activeWorkspaceId === WATCH_WORKSPACE_ID ? null : selectedGroupRange()) ?? undefined
  useWorkspaceStore.getState().closeTabInWorkspace(tab.id, scope === undefined ? opts : { ...opts, scope })
}

/**
 * A tab leaving for another window; `send` hands it there. Its unsaved text travels as a draft, so nothing is asked; with drafts not started it is an ordinary close (`close`, which the caller may wrap), question included.
 * Whatever fails, the tab comes back to where it was with its text. False (at once when nothing left) when the tab stayed or came back.
 */
export function moveTabOut(tabId: string, send: (tab: Tab) => unknown, close: (tabId: string) => void = closeTab): false | Promise<boolean> {
  const tab = useTabStore.getState().tabs[tabId]
  if (!tab || tab.locked) return false
  const home = useWorkspaceStore.getState().findWorkspaceByTab(tabId)
  const before = home ? home.tabs[home.tabs.indexOf(tabId) - 1] ?? null : undefined
  const order = useTabStore.getState().tabOrder
  const sent = () => new Promise((done) => done(send(tab))) // a `send` that throws has failed like one that rejects
  const back = () => {
    useTabStore.getState().addTab(tab)
    useTabStore.getState().reorderTabs(backInPlace(order, useTabStore.getState().tabOrder, [tab.id]))
    useTabStore.getState().setActiveTab(tab.id)
    const workspaces = useWorkspaceStore.getState()
    workspaces.insertTab(tab.id, home?.id, before)
    if (!workspaces.findWorkspaceByTab(tab.id)) workspaces.insertTab(tab.id) // its workspace is gone meanwhile: the one in front, not nowhere
    return false
  }
  const lost = dirtyKeysLostBy(new Set(collectLeaves(tab.layout).map((p) => p.id)))
  const handed = lost.length > 0 ? handOverEditorDrafts(lost) : undefined
  if (!handed) {
    close(tabId)
    return !useTabStore.getState().tabs[tabId] && sent().then(() => true, back)
  }
  removeTab(tab)
  // The buffers go only once the tab is with the other window: until then the text is still here, whatever became of the drafts.
  return handed.then(sent).then(
    () => { discardUnreferenced(lost); return true },
    () => { takeBackEditorDrafts(lost); return back() },
  )
}

/** After a move that failed: `now` with the ids that came `back` standing where they stood in `before`, each right after the nearest one that preceded it and is still there. The rest keep the order they have now. */
export function backInPlace(before: readonly string[], now: readonly string[], back: readonly string[]): string[] {
  const out = now.filter((id) => !back.includes(id))
  for (const id of before) {
    if (!back.includes(id) || !now.includes(id)) continue
    let i = before.indexOf(id) - 1
    while (i >= 0 && !out.includes(before[i])) i--
    out.splice(i < 0 ? 0 : out.indexOf(before[i]) + 1, 0, id)
  }
  return out
}

function editorKeyOf(content: PaneContent): string | null {
  return content.kind === 'editor' ? bufferKey(content.source, content.filePath) : null
}

/** Keys of dirty buffers that no pane outside `removed` shows; every tab's layout counts, `paneStates` does not (an unmounted tab has none). */
export function dirtyKeysLostBy(removed: ReadonlySet<string>): string[] {
  const kept = new Set<string>()
  const going = new Set<string>()
  for (const tab of Object.values(useTabStore.getState().tabs)) {
    scanPaneTree(tab.layout, (pane) => {
      const key = editorKeyOf(pane.content)
      if (key) (removed.has(pane.id) ? going : kept).add(key)
    })
  }
  const { buffers } = useEditorStore.getState()
  return [...going].filter((k) => !kept.has(k) && buffers[k]?.isDirty)
}

/** The keys that would be lost, once the user agrees (or there are none); null when they decline. */
export function confirmDiscard(removed: ReadonlySet<string>, messageKey = 'editor.close_dirty_confirm'): string[] | null {
  const lost = dirtyKeysLostBy(removed)
  if (lost.length > 0 && !window.confirm(useI18nStore.getState().t(messageKey))) return null
  return lost
}

/** Drop the agreed-to buffers, unless a pane still shows one (the removal did not happen, or the file was reopened meanwhile). */
export function discardUnreferenced(keys: readonly string[]): void {
  if (keys.length === 0) return
  const shown = new Set<string>()
  for (const tab of Object.values(useTabStore.getState().tabs)) {
    scanPaneTree(tab.layout, (pane) => {
      const key = editorKeyOf(pane.content)
      if (key) shown.add(key)
    })
  }
  for (const key of keys) if (!shown.has(key)) useEditorStore.getState().closeBuffer(key)
}

/** Ask first when the removal would drop unsaved edits, then remove, then drop them on purpose. False when the user declined. */
export function removePanesWithConfirm(removed: ReadonlySet<string>, remove: () => void): boolean {
  const lost = confirmDiscard(removed)
  if (!lost) return false
  remove()
  discardUnreferenced(lost)
  return true
}

export function closePane(tabId: string, paneId: string): void {
  const tab = useTabStore.getState().tabs[tabId]
  if (!tab) return
  // The last pane is the tab itself: the tab path owns the lock check and the cleanup.
  if (countLeaves(tab.layout) <= 1) { closeTab(tabId); return }
  removePanesWithConfirm(new Set([paneId]), () => useTabStore.getState().closePane(tabId, paneId))
}

/** `applyLayout` once the layout dialog has said that closed editors lose their unsaved changes: no second question. */
export function applyConfirmedLayout(tabId: string, pattern: LayoutPattern, keepIds: readonly string[]): void {
  const tab = useTabStore.getState().tabs[tabId]
  if (!tab) return
  const kept = new Set(collectLeaves(applyLayoutPattern(tab.layout, pattern, keepIds)).map((p) => p.id))
  const lost = dirtyKeysLostBy(new Set(collectLeaves(tab.layout).map((p) => p.id).filter((id) => !kept.has(id))))
  useTabStore.getState().applyLayout(tabId, pattern, keepIds)
  discardUnreferenced(lost)
}
