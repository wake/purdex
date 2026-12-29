// The session's root is another directory than the one the tree was listed from (tmux restarted, spec §7.1.2). Either a listing
// shows it (the whole tree is dropped and started over) or a write is refused with 409 `root_changed` (the panel closes). The tree
// is drawn by the real SessionRightPanel, so closing the panel is seen.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList, treeCreate, treeRename, treeDelete, openFile } = vi.hoisted(() => ({ treeList: vi.fn(), treeCreate: vi.fn(), treeRename: vi.fn(), treeDelete: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList, treeCreate, treeRename, treeDelete }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))
vi.mock('../../lib/resolve-pane-workspace', () => ({ resolveWorkspaceId: () => 'ws1' }))
vi.mock('../git-review/ChangesPanel', () => ({ ChangesPanel: () => <div data-testid="changes" /> }))

import { SessionRightPanel } from '../deck/SessionRightPanel'
import { clearAllPanels, conversationBinding, openPanel, readPanel, usePanel } from '../../lib/conversations/panel-memory'
import { clearAllTreeMemory, forgetTreeMemory, getTreeMemory, notifyTreeDirsChanged, settleTreeMemory, treeBinding, updateTreeMemory } from '../../lib/file-tree-memory'
import { useEditorStore } from '../../stores/useEditorStore'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'
import { useUndoToast } from '../../stores/useUndoToast'

const KEY = 'p1', BIND = conversationBinding('h1', 'sid')
const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
/** What the session's directory is now, and what is in it. Both roots hold `src` and `b.txt`: a path of one is a path of the other. */
let root = '/old'
const answer = (path: string, at = root): TreeListResult =>
  ({ root: at, entries: path === '' ? [e('src', true), e('b.txt'), e(at === '/old' ? 'only-old' : 'only-new')] : [e('a.ts')], truncated: false })
const names = () => screen.queryAllByTestId('file-tree-row').map((r) => r.getAttribute('data-path'))
const memory = () => getTreeMemory(KEY)!
const change = (f: Parameters<typeof updateTreeMemory>[1]) => act(() => { updateTreeMemory(KEY, f) })
const listed = (path: string) => treeList.mock.calls.filter((c) => c[2] === path).length
const showFiles = (tmuxInstance = 'i') => openPanel(KEY, BIND, { kind: 'files', hostId: 'h1', sessionCode: 's1', tmuxInstance })
const changed = (...paths: string[]) => act(async () => { notifyTreeDirsChanged('h1', paths) })

function Pane() {
  return usePanel(KEY, BIND) ? <SessionRightPanel paneKey={KEY} binding={BIND} turns={[]} active visible status="idle" capabilities={undefined} /> : null
}
async function openOldTree(tmuxInstance = 'i') {
  showFiles(tmuxInstance)
  render(<Pane />)
  await waitFor(() => expect(names()).toEqual(['src', 'b.txt', 'only-old']))
}

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
})
afterAll(() => {
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
})
beforeEach(() => {
  cleanup(); clearAllPanels(); clearAllTreeMemory()
  root = '/old'
  for (const f of [treeList, treeCreate, treeRename, treeDelete, openFile]) f.mockReset()
  treeList.mockImplementation(async (_h, _s, path) => answer(path))
  useFileTreePrefsStore.setState({ showHidden: false })
  useEditorStore.setState({ buffers: {}, paneStates: {} })
  useUndoToast.setState({ toast: null })
})

describe('a listing answers with another root', () => {
  it.each(['', 'src'])('of level "%s": the tree starts over from the new root, once', async (level) => {
    await openOldTree()
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await waitFor(() => expect(names()).toContain('src/a.ts'))
    change((m) => { m.selected = 'b.txt'; m.draft = { parent: '', kind: 'file', name: 'half' }; m.renaming = { path: 'b.txt', name: 'typed' }; m.scrollTop = 40 })
    const box = screen.getByTestId('file-tree-scroll')
    box.scrollTop = 40
    const [top, sub] = [listed(''), listed('src')]
    root = '/new'
    await changed(level ? '/old/src' : '/old')
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt', 'only-new']))
    expect(screen.queryAllByRole('textbox')).toEqual([])
    expect(memory()).toMatchObject({ rootAbs: '/new', selected: null, draft: null, renaming: null, scrollTop: 0, binding: treeBinding('h1', 's1', 'i') })
    expect(memory().expanded.size).toBe(0)
    expect(box.scrollTop).toBe(0)
    expect([listed('') - top, listed('src') - sub]).toEqual(level ? [1, 1] : [1, 0])
  })

  it('the same root keeps the draft and what is expanded', async () => {
    await openOldTree()
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await waitFor(() => expect(names()).toContain('src/a.ts'))
    change((m) => { m.draft = { parent: '', kind: 'file', name: 'half' } })
    await changed('/old')
    expect(names()).toContain('src/a.ts')
    expect(screen.getByDisplayValue('half')).toBeTruthy()
  })

  it('a late listing of a folder does not take away a tree the root was seen to be right for since', async () => {
    await openOldTree()
    change((m) => { m.expanded.add('src') })
    let late!: () => void
    treeList.mockImplementationOnce(() => new Promise((r) => { late = () => r(answer('src', '/new')) }))
    await changed('/old/src')
    await changed('/old')
    change((m) => { m.draft = { parent: '', kind: 'file', name: 'half' } })
    await act(async () => { late() })
    expect(memory()).toMatchObject({ rootAbs: '/old', draft: { name: 'half' } })
    expect(names()).toEqual(['src', 'src/a.ts', 'b.txt', 'only-old']) // the folder, whose only answer was not used, is listed again
  })

  it('a folder that keeps answering with another root than the root itself is not asked forever', async () => {
    await openOldTree()
    treeList.mockImplementation(async (_h, _s, path) => (path ? answer(path, '/new') : answer('')))
    const top = listed('')
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect([listed('') - top, listed('src')]).toEqual([2, 2])
  })

  it('another listing of the dropped tree that answers later changes nothing', async () => {
    await openOldTree()
    change((m) => { m.expanded.add('src') })
    let late!: () => void
    treeList.mockImplementation((_h, _s, path) => (path === 'src' ? new Promise((r) => { late = () => r(answer('src', '/old')) }) : Promise.resolve(answer(path))))
    await changed('/old/src')
    root = '/new'
    await changed('/old')
    await waitFor(() => expect(names()).toContain('only-new'))
    await act(async () => { late() })
    expect(memory().rootAbs).toBe('/new')
    expect(memory().children.has('src')).toBe(false)
  })

  it('asked before the generation was known: the new tree takes the one known when it is answered', async () => {
    await openOldTree('')
    let finish!: () => void
    treeList.mockImplementationOnce(() => new Promise((r) => { finish = () => r(answer('')) }))
    await changed('/old')
    act(() => { settleTreeMemory(KEY, treeBinding('h1', 's1', 'i')); showFiles('i') }) // as the pane does
    root = '/new'
    await act(async () => { finish() })
    await waitFor(() => expect(names()).toContain('only-new'))
    expect(memory().binding).toBe(treeBinding('h1', 's1', 'i'))
    act(() => settleTreeMemory(KEY, treeBinding('h1', 's1', 'j')))
    expect(getTreeMemory(KEY)).toBeUndefined()
  })

  it.each(['dialog', 'menu'])('an open delete %s of the old tree goes away, and does not come back with the old root', async (what) => {
    await openOldTree()
    if (what === 'menu') fireEvent.contextMenu(screen.getByText('b.txt'))
    else { change((m) => { m.selected = 'b.txt' }); fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' }) }
    const shown = () => (what === 'menu' ? screen.queryByRole('menu') : screen.queryByTestId('file-tree-delete-dialog'))
    expect(shown()).not.toBeNull()
    root = '/new'
    await changed('/old')
    await waitFor(() => expect(names()).toContain('only-new'))
    expect(shown()).toBeNull()
    root = '/old'
    await changed('/new')
    await waitFor(() => expect(names()).toContain('only-old'))
    expect(shown()).toBeNull()
    expect(treeDelete).not.toHaveBeenCalled()
  })

  it('right after a create: the file that was made is opened, not its namesake in the new root', async () => {
    await openOldTree()
    treeCreate.mockImplementation(async () => { root = '/new'; return 'x.ts' })
    change((m) => { m.draft = { parent: '', kind: 'file', name: 'x.ts' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1))
    expect(memory().rootAbs).toBe('/new')
    expect(openFile.mock.calls[0][0]).toMatchObject({ path: '/old/x.ts' })
    expect(openFile.mock.calls[0][2]).toMatchObject({ cwd: '/old' })
  })
})

describe('the tree starts over while a write is on its way', () => {
  it('a create that succeeded still opens the file it made, and leaves the new tree alone', async () => {
    let made!: () => void
    treeCreate.mockImplementation(() => new Promise((r) => { made = () => r('x.ts') }))
    await openOldTree()
    change((m) => { m.draft = { parent: '', kind: 'file', name: 'x.ts' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    root = '/new'
    await changed('/old')
    const calls = treeList.mock.calls.length
    await act(async () => { made() })
    expect(openFile).toHaveBeenCalledTimes(1)
    expect(openFile.mock.calls[0][0]).toMatchObject({ path: '/old/x.ts' })
    expect(memory().selected).toBeNull()
    expect(treeList.mock.calls.length).toBe(calls)
  })

  it.each(['before', 'after'])('a delete that failed %s that: its error is not shown on the new tree', async (when) => {
    let fail!: () => void
    treeDelete.mockImplementation(() => new Promise((_, j) => { fail = () => j(new Error('boom')) }))
    await openOldTree()
    change((m) => { m.selected = 'b.txt' })
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' })
    fireEvent.click(screen.getByTestId('file-tree-delete-confirm'))
    if (when === 'before') {
      await act(async () => { fail() })
      expect(screen.getByRole('alert').textContent).toBe('boom')
    }
    root = '/new'
    await changed('/old')
    if (when === 'after') await act(async () => { fail() })
    expect(names()).toContain('only-new')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

it('a delete of the old tree that fails late does not take the error of the new tree away', async () => {
  const fails: (() => void)[] = []
  treeDelete.mockImplementation(() => new Promise((_, j) => { const n = fails.length; fails.push(() => j(new Error(`boom ${n}`))) }))
  const remove = () => {
    change((m) => { m.selected = 'b.txt' })
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' })
    fireEvent.click(screen.getByTestId('file-tree-delete-confirm'))
  }
  await openOldTree()
  remove()
  root = '/new'
  await changed('/old')
  remove()
  await act(async () => { fails[1]() })
  await act(async () => { fails[0]() })
  expect(screen.getByRole('alert').textContent).toBe('boom 1')
})

const refused = () => Object.assign(new Error('raw daemon text'), { status: 409, fsCode: 'root_changed' })
const WRITES = [
  { name: 'create', call: treeCreate, req: { path: 'x', kind: 'dir' }, go: () => {
    change((m) => { m.draft = { parent: '', kind: 'dir', name: 'x' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  } },
  { name: 'rename', call: treeRename, req: { from: 'b.txt', to: 'c.txt' }, go: () => {
    change((m) => { m.renaming = { path: 'b.txt', name: 'c.txt' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  } },
  { name: 'delete', call: treeDelete, req: { path: 'b.txt' }, go: () => {
    change((m) => { m.selected = 'b.txt' })
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' })
    fireEvent.click(screen.getByTestId('file-tree-delete-confirm'))
  } },
]
const TOLD = expect.stringContaining('working directory has changed')

describe.each(WRITES)('$name refused with root_changed', ({ call, req, go }) => {
  it('sends the root the tree shows; the panel closes, the tree is forgotten and a toast says so', async () => {
    call.mockRejectedValue(refused())
    await openOldTree()
    go()
    await act(async () => {})
    expect(call).toHaveBeenCalledExactlyOnceWith('h1', 's1', { ...req, expectedRoot: '/old' })
    expect(readPanel(KEY)).toBeUndefined()
    expect(getTreeMemory(KEY)).toBeUndefined()
    expect(useUndoToast.getState().toast?.message).toEqual(TOLD)
  })

  it.each(['the tree started over', 'the panel shows the changes'])('answered after %s: that is left alone', async (meanwhile) => {
    let fail!: () => void
    call.mockImplementation(() => new Promise((_, j) => { fail = () => j(refused()) }))
    await openOldTree()
    go()
    await act(async () => {})
    const over = meanwhile === 'the tree started over'
    if (over) {
      act(() => forgetTreeMemory(KEY))
      change((m) => { m.binding = treeBinding('h1', 's1', 'i'); m.rootAbs = '/new' })
    } else act(() => openPanel(KEY, BIND, { kind: 'changes' }))
    const now = getTreeMemory(KEY)
    await act(async () => { fail() })
    expect(readPanel(KEY)?.content.kind).toBe(over ? 'files' : 'changes')
    expect(getTreeMemory(KEY)).toBe(over ? now : undefined)
    expect(useUndoToast.getState().toast?.message).toEqual(TOLD)
  })
})
