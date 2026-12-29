import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList, openFile } = vi.hoisted(() => ({ treeList: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))
vi.mock('../../lib/resolve-pane-workspace', () => ({ resolveWorkspaceId: () => 'ws1' }))

import { TreeUnsupportedError } from '../../lib/fs-tree-api'
import { FileTreePane } from './FileTreePane'
import { renderToString } from 'react-dom/server'
import { treeBinding, clearAllTreeMemory, getTreeMemory, updateTreeMemory } from '../../lib/file-tree-memory'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'
import { useQuickOpenStore } from '../../lib/quick-open/quick-open-store'

const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
const listing = (entries: TreeEntry[], truncated = false): TreeListResult => ({ root: '/proj', entries, truncated })

const base = { treeKey: 't1', paneId: 'p1', hostId: 'h1', sessionCode: 's1', tmuxInstance: 'i' }
const mount = () => render(<FileTreePane {...base} />)

// jsdom has no layout: the virtualizer reads the scroll box's size from offsetHeight / offsetWidth.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
})
afterAll(() => {
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
})

beforeEach(() => {
  cleanup()
  clearAllTreeMemory()
  treeList.mockReset()
  openFile.mockReset()
  useFileTreePrefsStore.setState({ showHidden: false })
})

const names = () => screen.queryAllByTestId('file-tree-row').map((r) => r.getAttribute('data-path'))

describe('FileTreePane', () => {
  it('the magnifier opens content search for this session', async () => {
    treeList.mockResolvedValue(listing([]))
    mount()
    fireEvent.click(screen.getByLabelText('Search file contents'))
    expect(useQuickOpenStore.getState().target).toEqual({ hostId: 'h1', sessionCode: 's1', sourceWorkspaceId: 'ws1', mode: 'content' })
    useQuickOpenStore.getState().close()
  })

  it('lists the root with folders first', async () => {
    treeList.mockResolvedValue(listing([e('b.txt'), e('src', true)]))
    mount()
    await waitFor(() => expect(names()).toEqual(['src', 'b.txt']))
    expect(treeList).toHaveBeenCalledWith('h1', 's1', '', false)
    expect(screen.getByText('proj')).toBeTruthy()
  })

  it('lists a folder when it is expanded; expanding it again draws the remembered level and lists it in the background', async () => {
    let srcListing = listing([e('a.ts')])
    treeList.mockImplementation(async (_h, _s, path) => (path === '' ? listing([e('src', true)]) : srcListing))
    mount()
    await waitFor(() => expect(names()).toEqual(['src']))
    expect(treeList).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('file-tree-row'))
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts']))
    expect(treeList).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    expect(names()).toEqual(['src'])
    srcListing = listing([e('a.ts'), e('b.ts')])
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    expect(names()).toEqual(['src', 'src/a.ts']) // remembered, at once
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts', 'src/b.ts']))
    expect(treeList).toHaveBeenCalledTimes(3)
  })

  it('toggling hidden files lists again with showHidden', async () => {
    treeList.mockResolvedValue(listing([e('a')]))
    mount()
    await waitFor(() => expect(names()).toEqual(['a']))
    fireEvent.click(screen.getByLabelText('Show hidden files'))
    await waitFor(() => expect(treeList).toHaveBeenLastCalledWith('h1', 's1', '', true))
    expect(useFileTreePrefsStore.getState().showHidden).toBe(true)
  })

  it('drops a listing that comes back after hidden files were switched', async () => {
    let resolveOld!: (r: TreeListResult) => void
    treeList.mockImplementationOnce(() => new Promise<TreeListResult>((r) => { resolveOld = r }))
    treeList.mockResolvedValueOnce(listing([e('.env'), e('a')]))
    mount()
    await waitFor(() => expect(treeList).toHaveBeenCalledTimes(1))
    useFileTreePrefsStore.setState({ showHidden: true })
    await waitFor(() => expect(names()).toEqual(['.env', 'a']))
    resolveOld(listing([e('a')])) // the old listing lands after the new one
    await new Promise((r) => setTimeout(r, 0))
    expect(names()).toEqual(['.env', 'a'])
  })

  it('drops a listing that comes back after the switch went there and back', async () => {
    let resolveOld!: (r: TreeListResult) => void
    treeList.mockImplementationOnce(() => new Promise<TreeListResult>((r) => { resolveOld = r }))
    treeList.mockResolvedValueOnce(listing([e('.env'), e('a')]))
    treeList.mockResolvedValueOnce(listing([e('new')]))
    mount()
    await waitFor(() => expect(treeList).toHaveBeenCalledTimes(1))
    useFileTreePrefsStore.setState({ showHidden: true })
    await waitFor(() => expect(names()).toEqual(['.env', 'a']))
    useFileTreePrefsStore.setState({ showHidden: false })
    await waitFor(() => expect(names()).toEqual(['new']))
    resolveOld(listing([e('old')])) // same setting as now, but older than the listing shown
    await new Promise((r) => setTimeout(r, 0))
    expect(names()).toEqual(['new'])
  })

  it('starts over when the pane is bound to another host, and drops the old host\'s late listing', async () => {
    let resolveOld!: (r: TreeListResult) => void
    treeList.mockImplementationOnce(() => new Promise<TreeListResult>((r) => { resolveOld = r }))
    treeList.mockResolvedValueOnce({ root: '/other', entries: [e('b')], truncated: false })
    const view = mount()
    await waitFor(() => expect(treeList).toHaveBeenCalledTimes(1))
    view.rerender(<FileTreePane {...base} hostId="h2" />)
    await waitFor(() => expect(names()).toEqual(['b']))
    expect(treeList).toHaveBeenLastCalledWith('h2', 's1', '', false)
    resolveOld(listing([e('a')]))
    await new Promise((r) => setTimeout(r, 0))
    expect(names()).toEqual(['b'])
    expect(screen.getByText('other')).toBeTruthy()
  })

  it('lists again when the pane is bound to another host after its root was listed', async () => {
    treeList.mockResolvedValueOnce(listing([e('a')]))
    treeList.mockResolvedValueOnce({ root: '/other', entries: [e('b')], truncated: false })
    const view = mount()
    await waitFor(() => expect(names()).toEqual(['a']))
    view.rerender(<FileTreePane {...base} sessionCode="s2" />)
    await waitFor(() => expect(names()).toEqual(['b']))
    expect(treeList).toHaveBeenLastCalledWith('h1', 's2', '', false)
  })

  it('on mount, an expanded folder with nothing remembered (changed on disk meanwhile) is listed again', async () => {
    updateTreeMemory('t1', (m) => {
      m.binding = treeBinding('h1', 's1', 'i')
      m.rootAbs = '/proj'
      m.expanded.add('src')
      m.children.set('', { entries: [e('src', true)], truncated: false })
    })
    mount()
    await waitFor(() => expect(treeList).toHaveBeenCalledWith('h1', 's1', 'src', false))
    expect(treeList).not.toHaveBeenCalledWith('h1', 's1', '', false)
  })

  it('does not draw a memory of another host even before the effect that resets it runs', () => {
    // renderToString runs no effects: what it returns is exactly the first render
    updateTreeMemory('t1', (m) => {
      m.binding = treeBinding('h-old', 's1', 'i')
      m.rootAbs = '/old'
      m.children.set('', { entries: [e('stale.txt')], truncated: false })
    })
    const html = renderToString(<FileTreePane {...base} />)
    expect(html).not.toContain('stale.txt')
  })

  it('points aria-activedescendant at the selected row', async () => {
    treeList.mockResolvedValue(listing([e('a b.txt'), e('c')]))
    mount()
    await waitFor(() => expect(names()).toEqual(['a b.txt', 'c']))
    const tree = screen.getByRole('tree')
    expect(tree.getAttribute('aria-activedescendant')).toBeNull()
    fireEvent.keyDown(tree, { key: 'ArrowDown' })
    const id = tree.getAttribute('aria-activedescendant')
    expect(id).toBeTruthy()
    expect(document.getElementById(id!)?.getAttribute('data-path')).toBe('a b.txt')
  })

  it('drops aria-activedescendant when the selected row is gone', async () => {
    treeList.mockResolvedValueOnce(listing([e('.env'), e('a')]))
    treeList.mockResolvedValueOnce(listing([e('a')]))
    useFileTreePrefsStore.setState({ showHidden: true })
    mount()
    await waitFor(() => expect(names()).toEqual(['.env', 'a']))
    const tree = screen.getByRole('tree')
    fireEvent.keyDown(tree, { key: 'ArrowDown' })
    expect(tree.getAttribute('aria-activedescendant')).toBeTruthy()
    useFileTreePrefsStore.setState({ showHidden: false })
    await waitFor(() => expect(names()).toEqual(['a']))
    expect(tree.getAttribute('aria-activedescendant')).toBeNull()
  })

  it('shows a truncated row', async () => {
    treeList.mockResolvedValue(listing([e('a')], true))
    mount()
    await screen.findByText('More entries exist but are not listed')
  })

  it('shows an error row with retry that lists the level again', async () => {
    treeList.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(listing([e('a')]))
    mount()
    await screen.findByText('boom')
    fireEvent.click(screen.getByText('Retry'))
    await waitFor(() => expect(names()).toEqual(['a']))
    expect(treeList).toHaveBeenCalledTimes(2)
  })

  it('opens a file by its absolute path', async () => {
    treeList.mockImplementation(async (_h, _s, path) =>
      path === '' ? listing([e('src', true)]) : listing([e('a.ts')]))
    mount()
    await waitFor(() => expect(names()).toEqual(['src']))
    fireEvent.click(screen.getByTestId('file-tree-row'))
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[1])
    expect(openFile).toHaveBeenCalledWith(
      { name: 'a.ts', path: '/proj/src/a.ts', extension: 'ts', size: 3, isDirectory: false },
      { type: 'daemon', hostId: 'h1' },
      { hostId: 'h1', cwd: '/proj', sourceWorkspaceId: 'ws1', sessionCode: 's1' },
    )
  })

  it('moves selection and expands/collapses from the keyboard', async () => {
    treeList.mockImplementation(async (_h, _s, path) =>
      path === '' ? listing([e('a', true), e('b.txt')]) : listing([e('c')]))
    mount()
    await waitFor(() => expect(names()).toEqual(['a', 'b.txt']))
    const tree = screen.getByRole('tree')
    fireEvent.keyDown(tree, { key: 'ArrowDown' })
    expect(getTreeMemory('t1')?.selected).toBe('a')
    fireEvent.keyDown(tree, { key: 'ArrowRight' })
    await waitFor(() => expect(names()).toEqual(['a', 'a/c', 'b.txt']))
    fireEvent.keyDown(tree, { key: 'ArrowDown' })
    expect(getTreeMemory('t1')?.selected).toBe('a/c')
    fireEvent.keyDown(tree, { key: 'ArrowUp' })
    fireEvent.keyDown(tree, { key: 'ArrowLeft' })
    expect(names()).toEqual(['a', 'b.txt'])
    fireEvent.keyDown(tree, { key: 'ArrowDown' })
    fireEvent.keyDown(tree, { key: 'Enter' })
    expect(openFile).toHaveBeenCalledTimes(1)
  })

  it('shows the old-daemon message', async () => {
    treeList.mockRejectedValue(new TreeUnsupportedError())
    mount()
    await screen.findByText("This host's daemon is too old. Update it to use the file tree.")
  })

  it('draws remembered levels on remount without listing them again', async () => {
    treeList.mockImplementation(async (_h, _s, path) =>
      path === '' ? listing([e('src', true)]) : listing([e('a.ts')]))
    const first = mount()
    await waitFor(() => expect(names()).toEqual(['src']))
    fireEvent.click(screen.getByTestId('file-tree-row'))
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[1])
    first.unmount()
    treeList.mockClear()
    mount()
    expect(names()).toEqual(['src', 'src/a.ts'])
    expect(treeList).not.toHaveBeenCalled()
    expect(getTreeMemory('t1')?.selected).toBe('src/a.ts')
  })

  it('lists again on remount when hidden files were switched while it was unmounted', async () => {
    treeList.mockImplementation(async (_h, _s, path) =>
      path === '' ? listing([e('src', true)]) : listing([e('a.ts')]))
    const first = mount()
    await waitFor(() => expect(names()).toEqual(['src']))
    fireEvent.click(screen.getByTestId('file-tree-row'))
    await waitFor(() => expect(names()).toEqual(['src', 'src/a.ts']))
    first.unmount()
    useFileTreePrefsStore.setState({ showHidden: true }) // switched in another tree
    treeList.mockClear()
    mount()
    await waitFor(() => expect(treeList).toHaveBeenCalledTimes(2))
    expect(treeList).toHaveBeenCalledWith('h1', 's1', '', true)
    expect(treeList).toHaveBeenCalledWith('h1', 's1', 'src', true)
  })

  it('restores scrollTop and records it on scroll', async () => {
    treeList.mockResolvedValue(listing([e('a')]))
    const first = mount()
    await waitFor(() => expect(names()).toEqual(['a']))
    const sc = screen.getByTestId('file-tree-scroll')
    sc.scrollTop = 120
    fireEvent.scroll(sc)
    expect(getTreeMemory('t1')?.scrollTop).toBe(120)
    first.unmount()
    mount()
    expect(screen.getByTestId('file-tree-scroll').scrollTop).toBe(120)
  })
})
