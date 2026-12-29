import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList, treeCreate, treeRename, openFile } = vi.hoisted(() => ({ treeList: vi.fn(), treeCreate: vi.fn(), treeRename: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList, treeCreate, treeRename }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))
vi.mock('../../lib/resolve-pane-workspace', () => ({ resolveWorkspaceId: () => 'ws1' }))

import { FileTreePane } from './FileTreePane'
import { clearAllTreeMemory, forgetTreeMemory, getTreeMemory, updateTreeMemory } from '../../lib/file-tree-memory'
import { useEditorStore } from '../../stores/useEditorStore'
import { useTabStore } from '../../stores/useTabStore'
import { makeEditorBuffer, makeEditorPaneState } from '../../stores/__tests__/editor-buffer-fixture'
import type { Tab } from '../../types/tab'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'

const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
const listing = (entries: TreeEntry[]): TreeListResult => ({ root: '/proj', entries, truncated: false })
const base = { treeKey: 't1', paneId: 'p1', hostId: 'h1', sessionCode: 's1', tmuxInstance: 'i' }
const mount = () => render(<FileTreePane {...base} />)
const names = () => screen.queryAllByTestId('file-tree-row').map((r) => r.getAttribute('data-path'))
const input = () => screen.getByRole('textbox') as HTMLInputElement
const type = (v: string) => fireEvent.change(input(), { target: { value: v } })

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
})
afterAll(() => {
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
})
beforeEach(() => {
  cleanup(); clearAllTreeMemory()
  treeList.mockReset(); treeCreate.mockReset(); treeRename.mockReset(); openFile.mockReset()
  useFileTreePrefsStore.setState({ showHidden: false })
  useEditorStore.setState({ buffers: {}, paneStates: {} })
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  treeList.mockImplementation(async (_h, _s, path) => (path === '' ? listing([e('src', true), e('b.txt')]) : listing([e('a.ts')])))
})

describe('FileTreePane create', () => {
  it('creates a file at the root, lists it again and opens it in the editor', async () => {
    treeCreate.mockResolvedValue('x.ts')
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    type('x.ts')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'x.ts', kind: 'file', expectedRoot: '/proj' }))
    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1))
    expect(openFile.mock.calls[0][0]).toMatchObject({ name: 'x.ts', path: '/proj/x.ts', isDirectory: false })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(getTreeMemory('t1')?.selected).toBe('x.ts')
    expect(treeList.mock.calls.filter((c) => c[2] === '').length).toBe(2)
  })

  it('creates a folder inside the selected folder, expanded, and does not open the editor', async () => {
    treeCreate.mockResolvedValue('src/d')
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0]) // selects and expands src
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New folder'))
    type('d')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'src/d', kind: 'dir', expectedRoot: '/proj' }))
    await waitFor(() => expect(getTreeMemory('t1')?.selected).toBe('src/d'))
    expect(openFile).not.toHaveBeenCalled()
  })

  it('uses the parent of a selected file as the target', async () => {
    treeCreate.mockResolvedValue('src/n.ts')
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await waitFor(() => expect(names()).toContain('src/a.ts'))
    fireEvent.click(screen.getByText('a.ts'))
    fireEvent.click(screen.getByLabelText('New file'))
    type('n.ts')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'src/n.ts', kind: 'file', expectedRoot: '/proj' }))
  })

  it('keeps the input and shows a message on 409', async () => {
    treeCreate.mockRejectedValue(Object.assign(new Error('exists'), { status: 409, fsCode: 'exists' }))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    type('b.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('That name already exists')).toBeTruthy()
    expect(input().value).toBe('b.txt')
    expect(openFile).not.toHaveBeenCalled()
  })

  it('Esc cancels without a request; an empty blur cancels too', async () => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByLabelText('New file'))
    fireEvent.blur(input())
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(treeCreate).not.toHaveBeenCalled()
  })

  it.each(['a/b', '.', '..'])('blocks the name %s before sending', async (name) => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    type(name)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('Invalid name')).toBeTruthy()
    expect(treeCreate).not.toHaveBeenCalled()
  })

  it('a late answer to an earlier create leaves a newer draft alone; a late failure is not shown on it', async () => {
    let finish!: () => void
    let fail!: () => void
    treeCreate.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    treeCreate.mockImplementationOnce(() => new Promise<void>((_, j) => { fail = () => j(Object.assign(new Error('x'), { status: 409, fsCode: 'exists' })) }))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New folder'))
    type('one')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalledTimes(1))
    updateTreeMemory('t1', (m) => { m.draft = { parent: '', kind: 'dir', name: 'two' } })
    finish()
    await waitFor(() => expect(treeList).toHaveBeenCalledTimes(2))
    expect(getTreeMemory('t1')?.draft).toEqual({ parent: '', kind: 'dir', name: 'two' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalledTimes(2))
    updateTreeMemory('t1', (m) => { m.draft = { parent: '', kind: 'file', name: 'three' } })
    fail()
    await new Promise((r) => setTimeout(r, 0))
    expect(getTreeMemory('t1')?.draft).toEqual({ parent: '', kind: 'file', name: 'three' })
    updateTreeMemory('t1', (m) => { m.draft = null })
  })

  it('a create answered after the tree moved to another session leaves the new tree alone and opens nothing', async () => {
    let finish!: () => void
    treeCreate.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    type('n.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeCreate).toHaveBeenCalled())
    forgetTreeMemory('t1')
    const fresh = updateTreeMemory('t1', (m) => { m.binding = 'other'; m.rootAbs = '/elsewhere' }, false)
    const calls = treeList.mock.calls.length
    finish()
    await new Promise((r) => setTimeout(r, 0))
    expect(fresh).toMatchObject({ binding: 'other', selected: null })
    expect(treeList.mock.calls.length).toBe(calls)
    expect(openFile).not.toHaveBeenCalled()
  })

  it('a failure other than an existing name shows the translated error, not the daemon text', async () => {
    treeCreate.mockRejectedValueOnce(Object.assign(new Error('raw daemon text'), { status: 403, fsCode: 'permission_denied' }))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New file'))
    type('n.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''))
    expect(screen.getByRole('alert').textContent).not.toContain('raw daemon text')
    updateTreeMemory('t1', (m) => { m.draft = null })
  })

  it('the draft and its text survive an unmount and remount', async () => {
    const view = mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getByLabelText('New folder'))
    type('half')
    view.unmount()
    mount()
    await waitFor(() => expect(input().value).toBe('half'))
    expect(getTreeMemory('t1')?.draft).toMatchObject({ parent: '', kind: 'dir', name: 'half' })
    updateTreeMemory('t1', (m) => { m.draft = null })
  })

  it('keys typed in the input do not reach the tree', async () => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[1]) // b.txt: open() once
    openFile.mockReset()
    fireEvent.click(screen.getByLabelText('New file'))
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    expect(getTreeMemory('t1')?.selected).toBe('b.txt')
  })
})

const select = async (row: string) => {
  await waitFor(() => expect(names()).toContain(row))
  fireEvent.click(screen.getByText(row.split('/').pop()!))
  openFile.mockReset()
}
const startRename = async (row: string) => {
  await select(row)
  fireEvent.keyDown(screen.getByRole('tree'), { key: 'F2' })
}

describe('FileTreePane rename', () => {
  it('F2 turns the row into an input with the stem selected; Enter in it does not open the file', async () => {
    mount()
    await startRename('b.txt')
    expect(input().value).toBe('b.txt')
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 1])
    fireEvent.keyDown(input(), { key: 'Enter' }) // unchanged name: just closes
    expect(openFile).not.toHaveBeenCalled()
    expect(treeRename).not.toHaveBeenCalled()
  })

  it('renames, lists the level again and tells the editor stores the absolute paths', async () => {
    treeRename.mockResolvedValue(undefined)
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeRename).toHaveBeenCalledWith('h1', 's1', { from: 'b.txt', to: 'c.txt', expectedRoot: '/proj' }))
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(getTreeMemory('t1')?.selected).toBe('c.txt')
    expect(treeList.mock.calls.filter((c) => c[2] === '').length).toBe(2)
  })

  it('an open dirty file follows the rename: the tab path changes and the buffer keeps its content', async () => {
    treeRename.mockResolvedValue(undefined)
    const tab: Tab = { id: 'T1', pinned: false, locked: false, createdAt: 0, layout: { type: 'leaf', pane: { id: 'P1', content: { kind: 'editor', source: { type: 'daemon', hostId: 'h1' }, filePath: '/proj/b.txt' } } } }
    useTabStore.setState({ tabs: { T1: tab }, tabOrder: ['T1'], activeTabId: 'T1', visitHistory: [] })
    useEditorStore.setState({
      buffers: { 'daemon:h1:/proj/b.txt': makeEditorBuffer({ content: 'unsaved', savedContent: 'saved', isDirty: true }) },
      paneStates: { P1: makeEditorPaneState('daemon:h1:/proj/b.txt') },
    })
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(useEditorStore.getState().buffers['daemon:h1:/proj/c.txt']).toBeDefined())
    const buf = useEditorStore.getState().buffers['daemon:h1:/proj/c.txt']
    expect(buf).toMatchObject({ content: 'unsaved', isDirty: true })
    expect(useEditorStore.getState().buffers['daemon:h1:/proj/b.txt']).toBeUndefined()
    const t = useTabStore.getState().tabs.T1
    expect(t.layout.type === 'leaf' && t.layout.pane.content).toMatchObject({ kind: 'editor', filePath: '/proj/c.txt' })
  })

  it('an expanded folder whose listing was still on its way is listed again under its new name', async () => {
    treeRename.mockResolvedValue(undefined)
    treeList.mockImplementation(async (_h, _s, path) => (path === '' ? listing([e('src', true), e('b.txt')]) : new Promise(() => {})))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await waitFor(() => expect(treeList).toHaveBeenCalledWith('h1', 's1', 'src', false))
    expect(getTreeMemory('t1')?.expanded.has('src')).toBe(true)
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'F2' })
    type('lib')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeList).toHaveBeenCalledWith('h1', 's1', 'lib', false))
  })

  it('a buffer opened at the target while the rename was on its way is not overwritten', async () => {
    let finish!: () => void
    treeRename.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    const tab: Tab = { id: 'T1', pinned: false, locked: false, createdAt: 0, layout: { type: 'leaf', pane: { id: 'P1', content: { kind: 'editor', source: { type: 'daemon', hostId: 'h1' }, filePath: '/proj/b.txt' } } } }
    useTabStore.setState({ tabs: { T1: tab }, tabOrder: ['T1'], activeTabId: 'T1', visitHistory: [] })
    useEditorStore.setState({ buffers: { 'daemon:h1:/proj/b.txt': makeEditorBuffer({ content: 'old', isDirty: true }) }, paneStates: { P1: makeEditorPaneState('daemon:h1:/proj/b.txt') } })
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeRename).toHaveBeenCalled())
    useEditorStore.setState((st) => ({ buffers: { ...st.buffers, 'daemon:h1:/proj/c.txt': makeEditorBuffer({ content: 'new', isDirty: true }) } }))
    finish()
    await waitFor(() => expect(treeList.mock.calls.length).toBeGreaterThan(1))
    expect(useEditorStore.getState().buffers['daemon:h1:/proj/c.txt']).toMatchObject({ content: 'new' })
    expect(useEditorStore.getState().buffers['daemon:h1:/proj/b.txt']).toMatchObject({ content: 'old' })
  })

  it('a rename answered after the tree moved to another session still moves the buffers, but leaves the new tree alone', async () => {
    let finish!: () => void
    treeRename.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    const tab: Tab = { id: 'T1', pinned: false, locked: false, createdAt: 0, layout: { type: 'leaf', pane: { id: 'P1', content: { kind: 'editor', source: { type: 'daemon', hostId: 'h1' }, filePath: '/proj/b.txt' } } } }
    useTabStore.setState({ tabs: { T1: tab }, tabOrder: ['T1'], activeTabId: 'T1', visitHistory: [] })
    useEditorStore.setState({ buffers: { 'daemon:h1:/proj/b.txt': makeEditorBuffer({ content: 'old', isDirty: true }) }, paneStates: { P1: makeEditorPaneState('daemon:h1:/proj/b.txt') } })
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeRename).toHaveBeenCalled())
    forgetTreeMemory('t1')
    const fresh = updateTreeMemory('t1', (m) => { m.binding = 'other'; m.selected = 'b.txt' }, false)
    const calls = treeList.mock.calls.length
    finish()
    await waitFor(() => expect(useEditorStore.getState().buffers['daemon:h1:/proj/c.txt']).toBeDefined())
    expect(getTreeMemory('t1')).toBe(fresh)
    expect(fresh).toMatchObject({ binding: 'other', selected: 'b.txt' })
    expect(treeList.mock.calls.length).toBe(calls)
  })

  it('refuses when a buffer is open at the target, and sends nothing', async () => {
    useEditorStore.setState({ buffers: { 'daemon:h1:/proj/c.txt': makeEditorBuffer({ content: 'orphan', isDirty: true }) } })
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('A file with that name is already open')).toBeTruthy()
    expect(treeRename).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers['daemon:h1:/proj/c.txt'].content).toBe('orphan')
  })

  it('a buffer under a folder at the target also refuses', async () => {
    useEditorStore.setState({ buffers: { 'daemon:h1:/proj/c/x.txt': makeEditorBuffer({ isDirty: true }) } })
    mount()
    await startRename('b.txt')
    type('c')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('A file with that name is already open')).toBeTruthy()
    expect(treeRename).not.toHaveBeenCalled()
  })

  it('409 keeps the input and does not touch the editor stores', async () => {
    treeRename.mockRejectedValue(Object.assign(new Error('exists'), { status: 409, fsCode: 'exists' }))
    mount()
    await startRename('b.txt')
    type('src')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('That name already exists')).toBeTruthy()
    expect(input().value).toBe('src')
  })

  it('a rename being typed survives an unmount and remount, and a blur with a changed name keeps it', async () => {
    const view = mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.blur(input())
    expect(input().value).toBe('c.txt')
    view.unmount()
    mount()
    await waitFor(() => expect(input().value).toBe('c.txt'))
    expect(getTreeMemory('t1')?.renaming).toMatchObject({ path: 'b.txt', name: 'c.txt' })
  })

  it('a blur with the name unchanged cancels', async () => {
    mount()
    await startRename('b.txt')
    fireEvent.blur(input())
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('typing again clears the message; another failure shows the translated error', async () => {
    treeRename.mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 409, fsCode: 'exists' }))
    treeRename.mockRejectedValueOnce(Object.assign(new Error('raw daemon text'), { status: 403, fsCode: 'permission_denied' }))
    mount()
    await startRename('b.txt')
    type('src')
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(await screen.findByText('That name already exists')).toBeTruthy()
    type('src2')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''))
    expect(screen.getByRole('alert').textContent).not.toContain('raw daemon text')
  })

  it('a late answer to an earlier rename leaves a newer rename alone, but still moves what the tree remembers', async () => {
    let finish!: () => void
    treeRename.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    mount()
    await startRename('b.txt')
    type('c.txt')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeRename).toHaveBeenCalled())
    updateTreeMemory('t1', (m) => { m.renaming = { path: 'src', name: 'lib' } })
    finish()
    await waitFor(() => expect(getTreeMemory('t1')?.selected).toBe('c.txt'))
    expect(getTreeMemory('t1')?.renaming).toEqual({ path: 'src', name: 'lib' })
  })

  it('a late failure of an earlier rename is not shown on a newer one', async () => {
    let fail!: () => void
    treeRename.mockImplementationOnce(() => new Promise<void>((_, j) => { fail = () => j(Object.assign(new Error('x'), { status: 409, fsCode: 'exists' })) }))
    mount()
    await startRename('b.txt')
    type('src')
    fireEvent.keyDown(input(), { key: 'Enter' })
    await waitFor(() => expect(treeRename).toHaveBeenCalled())
    updateTreeMemory('t1', (m) => { m.renaming = { path: 'src', name: 'lib' } })
    fail()
    await new Promise((r) => setTimeout(r, 0))
    expect(getTreeMemory('t1')?.renaming).toEqual({ path: 'src', name: 'lib' })
  })

  it('Esc cancels without a request', async () => {
    mount()
    await startRename('b.txt')
    type('zzz')
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(treeRename).not.toHaveBeenCalled()
  })
})

describe('FileTreePane context menu', () => {
  const writeText = vi.fn()
  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  })

  it('a row offers rename and both copies; copy path is absolute, copy relative is relative', async () => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.contextMenu(screen.getByText('b.txt'))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Rename', 'Delete', 'Copy path', 'Copy relative path'])
    fireEvent.click(screen.getByText('Copy path'))
    expect(writeText).toHaveBeenLastCalledWith('/proj/b.txt')
    fireEvent.contextMenu(screen.getByText('b.txt'))
    fireEvent.click(screen.getByText('Copy relative path'))
    expect(writeText).toHaveBeenLastCalledWith('b.txt')
  })

  it('Rename in the menu starts editing that row', async () => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.contextMenu(screen.getByText('b.txt'))
    fireEvent.click(screen.getByText('Rename'))
    expect(input().value).toBe('b.txt')
  })

  it('the root header has only the two copies', async () => {
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    fireEvent.contextMenu(screen.getByText('proj'))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Copy path', 'Copy relative path'])
    fireEvent.click(screen.getByText('Copy path'))
    expect(writeText).toHaveBeenLastCalledWith('/proj')
  })
})
