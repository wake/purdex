import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList, treeDelete } = vi.hoisted(() => ({ treeList: vi.fn(), treeDelete: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList, treeDelete }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: vi.fn() }))
vi.mock('../../lib/resolve-pane-workspace', () => ({ resolveWorkspaceId: () => 'ws1' }))

import { FileTreePane } from './FileTreePane'
import { clearAllTreeMemory, forgetTreeMemory, getTreeMemory, updateTreeMemory } from '../../lib/file-tree-memory'
import { useEditorStore } from '../../stores/useEditorStore'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'
import { makeEditorBuffer } from '../../stores/__tests__/editor-buffer-fixture'

const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
const listing = (entries: TreeEntry[]): TreeListResult => ({ root: '/proj', entries, truncated: false })
const base = { treeKey: 't1', paneId: 'p1', hostId: 'h1', sessionCode: 's1', tmuxInstance: 'i' }
const names = () => screen.queryAllByTestId('file-tree-row').map((r) => r.getAttribute('data-path'))
const row = (p: string) => screen.getAllByTestId('file-tree-row').find((r) => r.getAttribute('data-path') === p)!
const dirty = (content = 'unsaved') => makeEditorBuffer({ content, savedContent: 'old', isDirty: true })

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
  treeList.mockReset(); treeDelete.mockReset()
  useFileTreePrefsStore.setState({ showHidden: false })
  useEditorStore.setState({ buffers: {}, paneStates: {} })
  treeList.mockImplementation(async (_h, _s, path) => (path === '' ? listing([e('src', true), e('b.txt')]) : listing([e('a.ts')])))
})

async function mountAndSelect(path: string) {
  render(<FileTreePane {...base} />)
  await waitFor(() => expect(names()).toContain(path.split('/')[0]))
  updateTreeMemory('t1', (m) => { m.selected = path })
}
const pressDelete = () => fireEvent.keyDown(screen.getByRole('tree'), { key: 'Backspace' })

describe('FileTreePane delete', () => {
  it('Backspace on a file asks first; cancel sends nothing', async () => {
    await mountAndSelect('b.txt')
    pressDelete()
    expect(await screen.findByTestId('file-tree-delete-dialog')).toBeTruthy()
    fireEvent.click(screen.getByTestId('file-tree-delete-cancel'))
    expect(screen.queryByTestId('file-tree-delete-dialog')).toBeNull()
    expect(treeDelete).not.toHaveBeenCalled()
  })

  it('confirm deletes, lists the parent again, drops the selection and expansion under it', async () => {
    treeDelete.mockResolvedValue(undefined)
    await mountAndSelect('src')
    fireEvent.click(row('src')) // expands src
    await waitFor(() => expect(names()).toContain('src/a.ts'))
    updateTreeMemory('t1', (m) => { m.selected = 'src' })
    pressDelete()
    fireEvent.click(await screen.findByTestId('file-tree-delete-confirm'))
    await waitFor(() => expect(treeDelete).toHaveBeenCalledWith('h1', 's1', { path: 'src', expectedRoot: '/proj' }))
    await waitFor(() => expect(treeList.mock.calls.filter((c) => c[2] === '').length).toBe(2))
    const m = getTreeMemory('t1')!
    expect(m.selected).toBeNull()
    expect(m.expanded.has('src')).toBe(false)
    expect(m.children.has('src')).toBe(false)
  })

  it('context menu has Delete for entries, not for the root', async () => {
    await mountAndSelect('b.txt')
    fireEvent.contextMenu(screen.getByText('b.txt'))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Rename', 'Delete', 'Copy path', 'Copy relative path'])
    fireEvent.click(screen.getByText('Delete'))
    expect(await screen.findByTestId('file-tree-delete-dialog')).toBeTruthy()
  })

  it('protection (a): the dialog opens with focus on Cancel, so Enter cannot delete', async () => {
    await mountAndSelect('b.txt')
    pressDelete()
    const cancel = await screen.findByTestId('file-tree-delete-cancel')
    expect(document.activeElement).toBe(cancel)
    expect(treeDelete).not.toHaveBeenCalled()
  })

  it('protection (b): says it cannot be undone; a folder names itself and everything inside', async () => {
    await mountAndSelect('b.txt')
    pressDelete()
    expect((await screen.findByText(/cannot be undone/i)).textContent).toContain('b.txt')
    cleanup()
    await mountAndSelect('src')
    pressDelete()
    const msg = (await screen.findByText(/cannot be undone/i)).textContent!
    expect(msg).toContain('src')
    expect(msg).toContain('everything inside')
  })

  it('protection (c): Backspace in a rename box only edits the text', async () => {
    await mountAndSelect('b.txt')
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'F2' })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Backspace' })
    expect(screen.queryByTestId('file-tree-delete-dialog')).toBeNull()
    expect(treeDelete).not.toHaveBeenCalled()
  })

  it('protection (c): same for the new-file box', async () => {
    await mountAndSelect('b.txt')
    fireEvent.click(screen.getByLabelText('New file'))
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Backspace' })
    expect(screen.queryByTestId('file-tree-delete-dialog')).toBeNull()
  })

  it('names the unsaved files under a folder: descendants, one entry per file, same host only, not /proj/src2', async () => {
    useEditorStore.setState({
      buffers: {
        'daemon:h1:/proj/src/a.ts': dirty(),
        'daemon:h1:/proj/src/deep/b.ts': dirty(),
        'daemon:h1:/proj/src/clean.ts': makeEditorBuffer(),
        'daemon:h2:/proj/src/other.ts': dirty(),
        'daemon:h1:/proj/src2/x.ts': dirty(),
      },
      paneStates: {},
    })
    await mountAndSelect('src')
    pressDelete()
    await screen.findByTestId('file-tree-delete-note')
    const note = screen.getAllByTestId('file-tree-delete-item').map((i) => i.textContent).join('\n')
    expect(note).toContain('/proj/src/a.ts')
    expect(note).toContain('/proj/src/deep/b.ts')
    expect(note).not.toContain('clean.ts')
    expect(note).not.toContain('other.ts')
    expect(note).not.toContain('src2')
  })

  it('does not touch buffers: the unsaved content stays and closeBuffer is not called', async () => {
    treeDelete.mockResolvedValue(undefined)
    const closeBuffer = vi.fn()
    useEditorStore.setState({ buffers: { 'daemon:h1:/proj/b.txt': dirty('keep me') }, paneStates: {}, closeBuffer } as never)
    await mountAndSelect('b.txt')
    pressDelete()
    fireEvent.click(await screen.findByTestId('file-tree-delete-confirm'))
    await waitFor(() => expect(treeDelete).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByTestId('file-tree-delete-dialog')).toBeNull())
    expect(useEditorStore.getState().buffers['daemon:h1:/proj/b.txt'].content).toBe('keep me')
    expect(closeBuffer).not.toHaveBeenCalled()
  })

  it('a delete answered after the tree moved to another session leaves the new tree alone', async () => {
    let finish!: () => void
    treeDelete.mockImplementationOnce(() => new Promise<void>((r) => { finish = r }))
    await mountAndSelect('b.txt')
    pressDelete()
    fireEvent.click(await screen.findByTestId('file-tree-delete-confirm'))
    await waitFor(() => expect(treeDelete).toHaveBeenCalled())
    forgetTreeMemory('t1')
    const fresh = updateTreeMemory('t1', (m) => { m.binding = 'other'; m.selected = 'b.txt' }, false)
    const calls = treeList.mock.calls.length
    finish()
    await new Promise((r) => setTimeout(r, 0))
    expect(fresh.selected).toBe('b.txt')
    expect(treeList.mock.calls.length).toBe(calls)
  })

  it('a dialog opened for one session never deletes in another: it closes when the session changes', async () => {
    treeDelete.mockResolvedValue(undefined)
    const view = render(<FileTreePane {...base} />)
    await waitFor(() => expect(names()).toContain('src'))
    updateTreeMemory('t1', (m) => { m.selected = 'src' })
    pressDelete()
    await screen.findByTestId('file-tree-delete-dialog')
    view.rerender(<FileTreePane {...base} sessionCode="s2" />)
    expect(screen.queryByTestId('file-tree-delete-dialog')).toBeNull()
    expect(treeDelete).not.toHaveBeenCalled()
  })

  it('the unsaved-files note follows the buffers while the dialog is open', async () => {
    await mountAndSelect('src')
    pressDelete()
    await screen.findByTestId('file-tree-delete-dialog')
    expect(screen.queryByTestId('file-tree-delete-note')).toBeNull()
    act(() => { useEditorStore.setState({ buffers: { 'daemon:h1:/proj/src/a.ts': dirty() } }) })
    expect(screen.getByTestId('file-tree-delete-note')).toBeTruthy()
  })

  it('a failed delete shows the error and leaves the tree alone', async () => {
    treeDelete.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))
    await mountAndSelect('b.txt')
    pressDelete()
    fireEvent.click(await screen.findByTestId('file-tree-delete-confirm'))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(getTreeMemory('t1')?.selected).toBe('b.txt')
  })
})

describe('FileTreePane watch reload', () => {
  it('an event for an expanded level lists it again, one more time at most while one is running', async () => {
    const { notifyTreeDirsChanged } = await import('../../lib/file-tree-memory')
    render(<FileTreePane {...base} />)
    await waitFor(() => expect(names()).toContain('src'))
    fireEvent.click(row('src'))
    await waitFor(() => expect(names()).toContain('src/a.ts'))
    const srcCalls = () => treeList.mock.calls.filter((c) => c[2] === 'src').length
    const before = srcCalls()
    let release!: () => void
    treeList.mockImplementation((_h, _s, path) => new Promise((res) => { release = () => res(listing([e(path === 'src' ? 'new.ts' : 'src', path !== 'src')])) }))
    notifyTreeDirsChanged('h1', ['/proj/src'])
    notifyTreeDirsChanged('h1', ['/proj/src'])
    notifyTreeDirsChanged('h1', ['/proj/src'])
    expect(srcCalls()).toBe(before + 1)
    release()
    await waitFor(() => expect(srcCalls()).toBe(before + 2))
    release()
    await waitFor(() => expect(names()).toContain('src/new.ts'))
    expect(srcCalls()).toBe(before + 2)
  })

  it('a listing repeated after the generation became known does not take it away: the next generation still starts over', async () => {
    const { notifyTreeDirsChanged, treeBinding } = await import('../../lib/file-tree-memory')
    const view = render(<FileTreePane {...base} tmuxInstance="" />)
    await waitFor(() => expect(names()).toContain('src'))
    let release!: () => void
    treeList.mockImplementation(() => new Promise((res) => { release = () => res(listing([e('src', true)])) }))
    notifyTreeDirsChanged('h1', ['/proj'])
    notifyTreeDirsChanged('h1', ['/proj'])
    const n = treeList.mock.calls.length
    view.rerender(<FileTreePane {...base} />)
    expect(treeList.mock.calls.length).toBe(n) // remembered: not listed again
    release()
    await waitFor(() => expect(treeList.mock.calls.length).toBe(n + 1))
    expect(getTreeMemory('t1')?.binding).toBe(treeBinding('h1', 's1', 'i'))
    view.rerender(<FileTreePane {...base} tmuxInstance="j" />)
    expect(names()).toEqual([])
  })

  it.each([
    ['of a known generation, the new tree open', 'i', true], ['of an unknown generation, the new tree open', '', true],
    ['of a known generation, the new tree not opened yet', 'i', false],
  ])('a listing queued by an older tree is not made: %s', async (_n, from, opened) => {
    const { notifyTreeDirsChanged, treeBinding, settleTreeMemory } = await import('../../lib/file-tree-memory')
    const first = render(<FileTreePane {...base} tmuxInstance={from} />)
    await waitFor(() => expect(names()).toContain('src'))
    let release!: () => void
    treeList.mockImplementationOnce(() => new Promise((res) => { release = () => res(listing([e('old')])) }))
    notifyTreeDirsChanged('h1', ['/proj'])
    notifyTreeDirsChanged('h1', ['/proj'])
    treeList.mockResolvedValue(listing([e('new')]))
    // the restart: the pane closes the tree and drops what it remembers
    first.unmount()
    act(() => { settleTreeMemory('t1', treeBinding('h1', 's1', 'i')); settleTreeMemory('t1', treeBinding('h1', 's1', 'j')) })
    if (opened) {
      render(<FileTreePane {...base} tmuxInstance="j" />)
      await waitFor(() => expect(names()).toEqual(['new']))
    }
    const n = treeList.mock.calls.length
    await act(async () => { release() })
    expect(treeList.mock.calls.length).toBe(n)
    expect(names()).toEqual(opened ? ['new'] : [])
    expect(getTreeMemory('t1')?.binding).toBe(opened ? treeBinding('h1', 's1', 'j') : undefined)
  })

  it('an event for a folder that is not expanded lists nothing', async () => {
    const { notifyTreeDirsChanged } = await import('../../lib/file-tree-memory')
    render(<FileTreePane {...base} />)
    await waitFor(() => expect(names()).toContain('src'))
    const n = treeList.mock.calls.length
    notifyTreeDirsChanged('h1', ['/proj/src'])
    expect(treeList.mock.calls.length).toBe(n)
  })
})
