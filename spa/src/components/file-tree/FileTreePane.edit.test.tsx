import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList, treeCreate, openFile } = vi.hoisted(() => ({ treeList: vi.fn(), treeCreate: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList, treeCreate }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))
vi.mock('../../lib/resolve-pane-workspace', () => ({ resolveWorkspaceId: () => 'ws1' }))

import { FileTreePane } from './FileTreePane'
import { clearAllTreeMemory, getTreeMemory, updateTreeMemory } from '../../lib/file-tree-memory'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'

const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
const listing = (entries: TreeEntry[]): TreeListResult => ({ root: '/proj', entries, truncated: false })
const base = { treeKey: 't1', paneId: 'p1', hostId: 'h1', sessionCode: 's1' }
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
  treeList.mockReset(); treeCreate.mockReset(); openFile.mockReset()
  useFileTreePrefsStore.setState({ showHidden: false })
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
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'x.ts', kind: 'file' }))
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
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'src/d', kind: 'dir' }))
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
    await waitFor(() => expect(treeCreate).toHaveBeenCalledWith('h1', 's1', { path: 'src/n.ts', kind: 'file' }))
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
