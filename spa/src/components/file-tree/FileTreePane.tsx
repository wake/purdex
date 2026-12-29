import { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Eye, EyeSlash, FilePlus, FolderPlus, MagnifyingGlass } from '@phosphor-icons/react'
import { treeList, treeCreate, treeRename, treeDelete, TreeUnsupportedError } from '../../lib/fs-tree-api'
import { sortEntries } from '../../lib/file-tree-sort'
import {
  treeBinding, settleTreeMemory, forgetTreeMemory, getTreeMemory, treeMemoryBelongs, expandLevel, getTreeMemoryVersion, subscribeTreeMemory, updateTreeMemory, renamePathUnder, removePathUnder, registerTreeReloader, type TreeLevel, type TreeMemory,
} from '../../lib/file-tree-memory'
import { closePanel, readPanel } from '../../lib/conversations/panel-memory'
import { openFileAsBufferDirect } from '../../lib/register-modules/file-open-bootstrap'
import { bufferKey } from '../../lib/editor-buffer-key'
import { fsErrorText } from '../../lib/fs-error'
import { isPathUnder } from '../../lib/path-remap'
import { basename, join } from '../../lib/storage-paths'
import { DeleteConfirmDialog } from '../editor/storage/DeleteConfirmDialog'
import { Menu, type MenuEntry } from '../Menu'
import { applyPathMutation } from '../editor/storage/storage-actions'
import { useEditorStore } from '../../stores/useEditorStore'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useUndoToast } from '../../stores/useUndoToast'
import { resolveWorkspaceId } from '../../lib/resolve-pane-workspace'
import { useQuickOpenStore } from '../../lib/quick-open/quick-open-store'
import { FILE_TREE_ROW_HEIGHT, FileTreeRow, type FileTreeRowData } from './FileTreeRow'

type TreeMemoryDraft = TreeMemory['draft']
type EntryRow = Extract<FileTreeRowData, { kind: 'entry' }>

const dirOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
const invalidName = (name: string) => name.trim() === '' || name.includes('/') || name === '.' || name === '..'
const childPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

/** Listing requests are numbered across all trees, so a request from before a reset can never match a newer one. */
let loadSeq = 0

const rowId = (treeId: string, path: string) => `file-tree-${treeId}-${encodeURIComponent(path)}`

interface Props {
  /** Keys the memory: the pane key of the session pane that hosts the panel. */
  treeKey: string
  /** The hosting pane, to find its workspace when a file is opened. */
  paneId: string
  hostId: string
  sessionCode: string
  tmuxInstance: string
}

export function FileTreePane({ treeKey: treeId, paneId, hostId, sessionCode, tmuxInstance }: Props) {
  const t = useI18nStore((s) => s.t)
  const showHidden = useFileTreePrefsStore((s) => s.showHidden)
  useSyncExternalStore(subscribeTreeMemory, getTreeMemoryVersion, getTreeMemoryVersion)
  const binding = treeBinding(hostId, sessionCode, tmuxInstance)
  // Memory of another binding is not drawn: between this render and the effect that resets it, its rows must not be
  // clickable (they would open the old root's paths on the new host).
  const raw = getTreeMemory(treeId)
  const mem = treeMemoryBelongs(raw, hostId, sessionCode, tmuxInstance) ? raw : undefined
  const scrollRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async function list(path: string, again = false): Promise<void> {
    const hidden = useFileTreePrefsStore.getState().showHidden
    const req = ++loadSeq
    updateTreeMemory(treeId, (m) => { if (!m.binding) m.binding = binding; m.loads.set(path, req) }, false)
    let level: TreeLevel
    let rootAbs: string | undefined
    try {
      const res = await treeList(hostId, sessionCode, path, hidden)
      level = { entries: sortEntries(res.entries), truncated: res.truncated }
      rootAbs = res.root
    } catch (e) {
      level = e instanceof TreeUnsupportedError
        ? { entries: [], truncated: false, unsupported: true }
        : { entries: [], truncated: false, error: e instanceof Error ? e.message : String(e) }
    }
    const now = getTreeMemory(treeId)
    if (now?.loads.get(path) !== req) return // a newer listing of this level was started
    if (rootAbs && now.rootAbs && rootAbs !== now.rootAbs) {
      // A folder's answer may be older than what the root was last seen to be: the root's own listing decides (its newest wins).
      if (path) {
        await list('')
        // still the same tree: the folder has no usable answer yet, so it is asked once more
        if (!again && getTreeMemory(treeId) === now && now.loads.get(path) === req) await list(path, true)
        return
      }
      // The session's directory is another one: what is remembered (a draft too) is of the old root, and with the new root
      // written over it the next write would pass the daemon's check. The binding is the one known now, not this request's.
      forgetTreeMemory(treeId)
      updateTreeMemory(treeId, (m) => { m.binding = now.binding })
    }
    updateTreeMemory(treeId, (m) => {
      m.children.set(path, level)
      m.listedHidden = hidden
      if (rootAbs) m.rootAbs = rootAbs
    })
  }, [hostId, sessionCode, treeId, binding])

  // Mount: list the root unless it is remembered. Levels listed with the other hidden-files setting (switched here, or in
  // another tree while this one was unmounted) are all listed again.
  useEffect(() => {
    settleTreeMemory(treeId, binding)
    const m = getTreeMemory(treeId)
    if (m && m.children.size > 0 && m.listedHidden !== showHidden) {
      const open = ['', ...m.expanded]
      updateTreeMemory(treeId, (mm) => mm.children.clear())
      open.forEach((p) => void load(p))
    } else {
      // the root unless remembered, and open levels forgotten while unmounted (changed on disk meanwhile)
      for (const p of ['', ...(m?.expanded ?? [])]) if (!m?.children.has(p)) void load(p)
    }
  }, [treeId, binding, showHidden, load])

  // A folder the daemon reports changed is listed again; while one listing runs, more events add at most one more.
  useEffect(() => {
    const state = new Map<string, boolean>() // path -> another listing wanted
    const run = (path: string) => {
      if (state.has(path)) { state.set(path, true); return }
      state.set(path, false)
      const mine = getTreeMemory(treeId)
      void load(path).finally(() => {
        const again = state.get(path)
        state.delete(path)
        // the memory was dropped meanwhile (another session or generation): the listing was for a tree that is gone
        if (again && getTreeMemory(treeId) === mine) run(path)
      })
    }
    return registerTreeReloader(treeId, run)
  }, [treeId, load])

  const rows = useMemo<FileTreeRowData[]>(() => {
    const out: FileTreeRowData[] = []
    const walk = (dir: string, depth: number) => {
      const level = mem?.children.get(dir)
      if (!level) return
      if (level.error) out.push({ kind: 'error', path: dir, depth, message: level.error })
      if (mem?.draft?.parent === dir) out.push({ kind: 'draft', path: `${dir}\0draft`, depth, isDir: mem.draft.kind === 'dir' })
      for (const en of level.entries) {
        const path = childPath(dir, en.name)
        out.push({ kind: 'entry', path, name: en.name, isDir: en.isDir, depth, size: en.size })
        if (en.isDir && mem?.expanded.has(path)) walk(path, depth + 1)
      }
      if (level.truncated) out.push({ kind: 'truncated', path: dir, depth })
    }
    walk('', 0)
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mem is mutated in place; the store version re-renders us
  }, [mem, getTreeMemoryVersion()])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => FILE_TREE_ROW_HEIGHT,
    overscan: 8,
    initialRect: { width: 300, height: 400 }, // fallback for environments without layout (jsdom)
    initialOffset: mem?.scrollTop ?? 0,
  })

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = getTreeMemory(treeId)?.scrollTop ?? 0
  }, [treeId, mem])

  const toggle = (path: string) => {
    const open = !getTreeMemory(treeId)?.expanded.has(path)
    updateTreeMemory(treeId, (m) => { if (open) expandLevel(m, path); else { m.expanded.delete(path); m.openedAt.delete(path) } })
    if (open) void load(path) // a remembered level is drawn at once and listed again in the background
  }

  const select = (path: string) => updateTreeMemory(treeId, (m) => { m.selected = path })

  const open = (row: Pick<EntryRow, 'name' | 'path' | 'size'>, rootAbs = getTreeMemory(treeId)?.rootAbs) => {
    const workspaceId = resolveWorkspaceId(paneId)
    if (!rootAbs || !workspaceId) return
    const dot = row.name.lastIndexOf('.')
    openFileAsBufferDirect(
      { name: row.name, path: join(rootAbs, row.path), extension: dot > 0 ? row.name.slice(dot + 1) : '', size: row.size, isDirectory: false },
      { type: 'daemon', hostId },
      { hostId, cwd: rootAbs, sourceWorkspaceId: workspaceId, sessionCode },
    )
  }

  /** A write refused because the session's directory is another one by now: the tree it was asked in is closed. Returns whether it was that. */
  const rootChanged = (e: unknown, mine: TreeMemory): boolean => {
    if ((e as { fsCode?: string }).fsCode !== 'root_changed') return false
    if (getTreeMemory(treeId) === mine) {
      if (readPanel(treeId)?.content.kind === 'files') closePanel(treeId)
      forgetTreeMemory(treeId)
    }
    useUndoToast.getState().show(t('file_tree.root_changed'))
    return true
  }
  const nameErrorText = (e: unknown) => ((e as { fsCode?: string }).fsCode === 'exists' ? t('file_tree.name_exists') : fsErrorText(e, t))

  const setDraft = (change: (d: NonNullable<TreeMemoryDraft>) => void) =>
    updateTreeMemory(treeId, (m) => { if (m.draft) change(m.draft) })

  const startDraft = (kind: 'file' | 'dir') => {
    const sel = rows.find((r): r is EntryRow => r.kind === 'entry' && r.path === mem?.selected)
    const parent = !sel ? '' : sel.isDir ? sel.path : dirOf(sel.path)
    updateTreeMemory(treeId, (m) => { if (parent) expandLevel(m, parent); m.draft = { parent, kind, name: '' } })
    if (parent && !getTreeMemory(treeId)?.children.has(parent)) void load(parent)
  }

  const submitDraft = async (name: string) => {
    const mine = getTreeMemory(treeId)
    const d = mine?.draft
    if (!d || !mine.rootAbs) return
    if (invalidName(name)) return setDraft((x) => { x.error = t('file_tree.invalid_name') })
    const path = childPath(d.parent, name)
    try {
      await treeCreate(hostId, sessionCode, { path, kind: d.kind, expectedRoot: mine.rootAbs })
    } catch (e) {
      if (rootChanged(e, mine)) return
      const msg = nameErrorText(e)
      return setDraft((x) => { if (x === d) x.error = msg })
    }
    const now = getTreeMemory(treeId)
    if (now === mine) {
      updateTreeMemory(treeId, (m) => { if (m.draft === d) { m.draft = null; m.selected = path } }) // a newer draft is left alone
      await load(d.parent)
    } else if (now?.binding !== mine.binding) return // the tree of another session is not this one's
    // the tree may have started over from another root, before the answer or in that listing: the file is in this one
    if (d.kind === 'file') open({ name, path, size: 0 }, mine.rootAbs)
  }

  const setRenaming = (change: (r: NonNullable<TreeMemory['renaming']>) => void) =>
    updateTreeMemory(treeId, (m) => { if (m.renaming) change(m.renaming) })

  const startRename = (path: string) =>
    updateTreeMemory(treeId, (m) => { m.renaming = { path, name: basename(path) } })

  const submitRename = async (name: string) => {
    const m = getTreeMemory(treeId)
    const r = m?.renaming
    if (!m || !r || !m.rootAbs) return
    if (invalidName(name)) return setRenaming((x) => { x.error = t('file_tree.invalid_name') })
    const to = childPath(dirOf(r.path), name)
    if (to === r.path) return updateTreeMemory(treeId, (mm) => { mm.renaming = null })
    const rootAbs = m.rootAbs
    const target = bufferKey({ type: 'daemon', hostId }, join(rootAbs, to))
    // applyPathMutation re-keys over a buffer already at the target (an orphan not yet saved back): refuse instead.
    const targetTaken = () => Object.keys(useEditorStore.getState().buffers).some((k) => k === target || k.startsWith(`${target}/`))
    if (targetTaken()) return setRenaming((x) => { x.error = t('file_tree.open_buffer_exists') })
    try {
      await treeRename(hostId, sessionCode, { from: r.path, to, expectedRoot: rootAbs })
    } catch (e) {
      if (rootChanged(e, m)) return
      const msg = nameErrorText(e)
      return setRenaming((x) => { if (x === r) x.error = msg })
    }
    // A buffer opened at the target while this was on its way is not overwritten: the old one stays at the old path,
    // which is gone, so the editor shows it as deleted from disk and nothing unsaved is lost.
    if (!targetTaken()) applyPathMutation({ type: 'daemon', hostId }, join(rootAbs, r.path), join(rootAbs, to))
    // the disk did change, so the buffers move above either way; a tree reset meanwhile (another session) is left alone
    if (getTreeMemory(treeId) !== m) return
    updateTreeMemory(treeId, (mm) => { if (mm.renaming === r) mm.renaming = null; renamePathUnder(mm, r.path, to) })
    const after = getTreeMemory(treeId)
    // levels under the new path whose listing was dropped by the rename are listed again
    after?.expanded.forEach((p) => { if (isPathUnder(p, to) && !after.children.has(p)) void load(p) })
    await load(dirOf(to))
  }

  // The dialog belongs to the tree (its memory) it was opened in: it is not drawn, and deletes nothing, once that one is gone.
  const [pendingDelete, setPendingDelete] = useState<{ path: string; isDir: boolean; of: TreeMemory } | null>(null)
  const pending = pendingDelete && pendingDelete.of === mem ? pendingDelete : null
  // while the dialog is open its unsaved-files note follows the buffers
  useEditorStore((s) => (pending ? s.buffers : null))
  const [deleteError, setDeleteError] = useState<{ text: string; of: TreeMemory } | null>(null)

  // Unsaved buffers at or under the target (orphans without a tab included): the dialog names them, nothing here touches them.
  const dirtyUnder = (path: string): string[] => {
    const rootAbs = getTreeMemory(treeId)?.rootAbs
    if (!rootAbs) return []
    const prefix = bufferKey({ type: 'daemon', hostId }, '')
    const target = bufferKey({ type: 'daemon', hostId }, join(rootAbs, path))
    return Object.entries(useEditorStore.getState().buffers)
      .filter(([k, b]) => b.isDirty && (k === target || k.startsWith(`${target}/`)))
      .map(([k]) => k.slice(prefix.length))
  }

  const askDelete = (path: string) => {
    if (!mem) return
    const isDir = !!getTreeMemory(treeId)?.children.has(path) || rows.some((r) => r.kind === 'entry' && r.path === path && r.isDir)
    setDeleteError(null)
    setPendingDelete({ path, isDir, of: mem })
  }

  const confirmDelete = async () => {
    const p = pending
    setPendingDelete(null)
    if (!p) return
    const mine = p.of
    if (!mine.rootAbs || getTreeMemory(treeId) !== mine) return
    try {
      await treeDelete(hostId, sessionCode, { path: p.path, expectedRoot: mine.rootAbs })
    } catch (e) {
      if (rootChanged(e, mine)) return
      if (getTreeMemory(treeId) === mine) setDeleteError({ text: fsErrorText(e, t), of: mine })
      return
    }
    // a tree reset meanwhile (another session) is not this one's any more
    if (getTreeMemory(treeId) !== mine) return
    updateTreeMemory(treeId, (m) => removePathUnder(m, p.path))
    await load(dirOf(p.path))
  }

  // path of the row the menu is for ('' is the root), and the tree it is in (see the dialog); the menu is anchored under that row's element
  const [openedMenu, setMenu] = useState<{ path: string; of: TreeMemory | undefined } | null>(null)
  const menu = openedMenu && openedMenu.of === mem ? openedMenu.path : null
  const menuAnchor = useRef<HTMLElement | null>(null)
  const openMenu = (path: string, el: HTMLElement) => {
    menuAnchor.current = el
    if (path) select(path)
    setMenu({ path, of: mem })
  }
  const menuItems = (path: string): MenuEntry[] => {
    const rootAbs = getTreeMemory(treeId)?.rootAbs ?? ''
    const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {})
    return [
      ...(path ? [
        { id: 'rename', label: t('file_tree.rename'), onSelect: () => startRename(path) },
        { id: 'delete', label: t('file_tree.delete'), onSelect: () => askDelete(path) },
      ] : []),
      { id: 'copy-path', label: t('file_tree.copy_path'), onSelect: () => copy(join(rootAbs, path)) },
      { id: 'copy-relative', label: t('file_tree.copy_relative_path'), onSelect: () => copy(path || '.') },
    ]
  }

  const activate = (row: EntryRow) => {
    select(row.path)
    if (row.isDir) toggle(row.path)
    else open(row)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    const entries = rows.filter((r): r is EntryRow => r.kind === 'entry')
    const selected = getTreeMemory(treeId)?.selected
    const i = entries.findIndex((r) => r.path === selected)
    const cur = entries[i]
    let next: EntryRow | undefined
    if (e.key === 'ArrowDown') next = entries[Math.min(i + 1, entries.length - 1)]
    else if (e.key === 'ArrowUp') next = entries[Math.max(i - 1, 0)]
    else if (e.key === 'ArrowRight' && cur?.isDir && !mem?.expanded.has(cur.path)) toggle(cur.path)
    else if (e.key === 'ArrowLeft' && cur?.isDir && mem?.expanded.has(cur.path)) toggle(cur.path)
    else if (e.key === 'Enter' && cur) activate(cur)
    else if (e.key === 'F2' && cur) startRename(cur.path)
    else if (e.key === 'Backspace' && cur) askDelete(cur.path)
    else return
    e.preventDefault()
    if (next) {
      select(next.path)
      virtualizer.scrollToIndex(rows.indexOf(next))
    }
  }

  // only a row that is drawn can be the active descendant
  const activeRendered = mem?.selected != null &&
    virtualizer.getVirtualItems().some((v) => rows[v.index]?.kind === 'entry' && rows[v.index].path === mem.selected)
  const unsupported = mem?.children.get('')?.unsupported
  const rootName = mem?.rootAbs ? basename(mem.rootAbs) : ''
  const hiddenLabel = t('file_tree.show_hidden')
  const HiddenIcon = showHidden ? Eye : EyeSlash

  return (
    <div className="h-full flex flex-col bg-surface-primary">
      <div
        className="shrink-0 flex items-center gap-2 px-2 h-8 border-b border-border-subtle text-xs text-text-primary"
        onContextMenu={(e) => { e.preventDefault(); openMenu('', e.currentTarget) }}
      >
        <span className="truncate flex-1 font-medium">{rootName}</span>
        {([['file', FilePlus, 'file_tree.new_file'], ['dir', FolderPlus, 'file_tree.new_folder']] as const).map(([kind, Icon, key]) => (
          <button
            key={kind}
            type="button"
            aria-label={t(key)}
            title={t(key)}
            disabled={!mem?.rootAbs}
            onClick={() => startDraft(kind)}
            className="p-1 rounded text-text-muted hover:text-text-primary hover:bg-surface-hover disabled:opacity-40"
          >
            <Icon size={14} />
          </button>
        ))}
        <button
          type="button"
          aria-label={t('quick_open.search_content')}
          title={t('quick_open.search_content')}
          onClick={() => {
            const sourceWorkspaceId = resolveWorkspaceId(paneId)
            if (sourceWorkspaceId) useQuickOpenStore.getState().open({ hostId, sessionCode, sourceWorkspaceId, mode: 'content' })
          }}
          className="p-1 rounded text-text-muted hover:text-text-primary hover:bg-surface-hover"
        >
          <MagnifyingGlass size={14} />
        </button>
        <button
          type="button"
          aria-label={hiddenLabel}
          title={hiddenLabel}
          aria-pressed={showHidden}
          onClick={() => useFileTreePrefsStore.getState().setShowHidden(!showHidden)}
          className="p-1 rounded text-text-muted hover:text-text-primary hover:bg-surface-hover"
        >
          <HiddenIcon size={14} />
        </button>
      </div>
      {unsupported ? (
        <div className="p-3 text-xs text-text-muted">{t('file_tree.unsupported')}</div>
      ) : (
        <div
          ref={scrollRef}
          data-testid="file-tree-scroll"
          role="tree"
          tabIndex={0}
          aria-activedescendant={activeRendered ? rowId(treeId, mem!.selected!) : undefined}
          onKeyDown={onKeyDown}
          onScroll={(e) => updateTreeMemory(treeId, (m) => { m.scrollTop = e.currentTarget.scrollTop }, false)}
          className="flex-1 overflow-auto outline-none"
        >
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((v) => {
              const row = rows[v.index]
              return (
                <div key={`${row.kind}:${row.path}`} style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${v.start}px)` }}>
                  <FileTreeRow
                    id={rowId(treeId, row.path)}
                    row={row}
                    selected={row.kind === 'entry' && mem?.selected === row.path}
                    expanded={row.kind === 'entry' && !!mem?.expanded.has(row.path)}
                    edit={row.kind === 'entry' && mem?.renaming?.path === row.path ? {
                      initial: mem.renaming.name,
                      error: mem.renaming.error,
                      selectStem: true,
                      keepOnBlur: (v) => v.trim() !== '' && v !== basename(row.path),
                      onChange: (v) => updateTreeMemory(treeId, (m) => { if (m.renaming) { m.renaming.name = v; m.renaming.error = undefined } }, mem?.renaming?.error !== undefined),
                      onSubmit: (v) => void submitRename(v),
                      onCancel: () => updateTreeMemory(treeId, (m) => { m.renaming = null }),
                    } : row.kind === 'draft' && mem?.draft ? {
                      initial: mem.draft.name,
                      error: mem.draft.error,
                      keepOnBlur: (v) => v.trim() !== '',
                      onChange: (v) => updateTreeMemory(treeId, (m) => { if (m.draft) { m.draft.name = v; m.draft.error = undefined } }, mem?.draft?.error !== undefined),
                      onSubmit: (v) => void submitDraft(v),
                      onCancel: () => updateTreeMemory(treeId, (m) => { m.draft = null }),
                    } : undefined}
                    onContextMenu={(r, el) => openMenu(r.path, el)}
                    onActivate={activate}
                    onRetry={(p) => void load(p)}
                  />
                </div>
              )
            })}
          </div>
        </div>
      )}
      {deleteError && deleteError.of === mem && <div role="alert" className="shrink-0 px-2 py-1 text-xs text-status-error">{deleteError.text}</div>}
      {pending && (
        <DeleteConfirmDialog
          testIdPrefix="file-tree-delete"
          initialFocus="cancel"
          title={t('file_tree.delete_title', { name: basename(pending.path) })}
          message={t(pending.isDir ? 'file_tree.delete_folder_message' : 'file_tree.delete_file_message', { name: basename(pending.path) })}
          note={dirtyUnder(pending.path).length ? t('file_tree.delete_unsaved_note', { count: dirtyUnder(pending.path).length }) : undefined}
          paths={dirtyUnder(pending.path).length ? dirtyUnder(pending.path) : [join(getTreeMemory(treeId)?.rootAbs ?? '', pending.path)]}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void confirmDelete()}
        />
      )}
      <Menu trigger={menuAnchor} open={menu !== null} onClose={() => setMenu(null)} items={menu === null ? [] : menuItems(menu)} label={t('file_tree.menu')} />
    </div>
  )
}
