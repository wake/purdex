import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const { fsListFiles, openFile } = vi.hoisted(() => ({ fsListFiles: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/file-open/fs-search', () => ({ fsListFiles }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))

import { QuickOpenDialog } from './QuickOpenDialog'
import { useQuickOpenStore, filesCache } from '../../lib/quick-open/quick-open-store'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'

const target = { hostId: 'h1', sessionCode: 's1', sourceWorkspaceId: 'ws1', mode: 'files' as const }
const caps = (c: string[]) => useNexHostStore.setState({ byHost: { h1: { daemonCapabilities: c } } } as never)
const listing = (files: string[], truncated = false) => ({ root: '/proj', files, truncated })
const input = () => screen.getByRole('combobox') as HTMLInputElement
const rows = () => screen.queryAllByRole('option').map((r) => r.textContent)

beforeEach(() => {
  cleanup()
  fsListFiles.mockReset()
  openFile.mockReset()
  filesCache.clear()
  caps(['fs.search.v2'])
  useQuickOpenStore.setState({ target: null })
})

const openDialog = () => {
  useQuickOpenStore.getState().open(target)
  return render(<QuickOpenDialog />)
}

describe('QuickOpenDialog', () => {
  it('draws nothing without a target', () => {
    render(<QuickOpenDialog />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('lists files on open, filters on input, and focuses the input', async () => {
    fsListFiles.mockResolvedValue(listing(['src/a.ts', 'src/b.ts', 'README.md']))
    openDialog()
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(document.activeElement).toBe(input())
    fireEvent.change(input(), { target: { value: 'readme' } })
    expect(rows()).toEqual(['README.md'])
    expect(fsListFiles).toHaveBeenCalledTimes(1)
  })

  it('Down + Enter opens the file with the absolute path, session and the workspace captured at open', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts', 'dir/b.md']))
    openDialog()
    await waitFor(() => expect(rows()).toHaveLength(2))
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile).toHaveBeenCalledWith(
      { name: 'b.md', path: '/proj/dir/b.md', extension: 'md', size: 0, isDirectory: false },
      { type: 'daemon', hostId: 'h1' },
      { hostId: 'h1', cwd: '/proj', sessionCode: 's1', sourceWorkspaceId: 'ws1' },
    )
    expect(useQuickOpenStore.getState().target).toBeNull()
  })

  it('Escape closes and aborts the request', async () => {
    let signal: AbortSignal | undefined
    fsListFiles.mockImplementation((_h: string, _s: string, sig: AbortSignal) => { signal = sig; return new Promise(() => {}) })
    openDialog()
    expect(screen.getByText('Loading…')).toBeTruthy()
    fireEvent.keyDown(input(), { key: 'Escape' })
    expect(useQuickOpenStore.getState().target).toBeNull()
    expect(signal?.aborted).toBe(true)
  })

  it('returns focus to the previously focused element on close', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts']))
    const btn = document.createElement('button')
    document.body.appendChild(btn)
    btn.focus()
    openDialog()
    await waitFor(() => expect(rows()).toHaveLength(1))
    fireEvent.keyDown(input(), { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(btn))
    btn.remove()
  })

  it('draws the cache first on a second open, then lists again', async () => {
    fsListFiles.mockResolvedValueOnce(listing(['a.ts']))
    const first = openDialog()
    await waitFor(() => expect(rows()).toEqual(['a.ts']))
    first.unmount()
    useQuickOpenStore.getState().close()
    let resolve!: (v: unknown) => void
    fsListFiles.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    openDialog()
    expect(rows()).toEqual(['a.ts'])
    expect(fsListFiles).toHaveBeenCalledTimes(2)
    resolve(listing(['a.ts', 'b.ts']))
    await waitFor(() => expect(rows()).toHaveLength(2))
  })

  it('says the list may be incomplete, or how many are listed at the cap', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts'], true))
    const first = openDialog()
    await waitFor(() => expect(screen.getByText('Results may be incomplete')).toBeTruthy())
    first.unmount()
    useQuickOpenStore.getState().close()
    filesCache.clear()
    fsListFiles.mockResolvedValue(listing(Array.from({ length: 20000 }, (_, i) => `f${i}`), true))
    openDialog()
    await waitFor(() => expect(screen.getByText('Only the first 20000 are listed')).toBeTruthy())
  })

  it('shows the error with a retry that lists again', async () => {
    fsListFiles.mockRejectedValueOnce(new Error('fs list failed: 500 {"error":"boom"}'))
    openDialog()
    await waitFor(() => expect(screen.getByText("Couldn't load the file list.")).toBeTruthy())
    expect(screen.queryByText(/boom/)).toBeNull()
    fsListFiles.mockResolvedValueOnce(listing(['a.ts']))
    fireEvent.click(screen.getByText('Retry'))
    await waitFor(() => expect(rows()).toEqual(['a.ts']))
  })

  it('sends no request without fs.search.v2', () => {
    caps([])
    openDialog()
    expect(screen.getByText(/too old/)).toBeTruthy()
    expect(fsListFiles).not.toHaveBeenCalled()
  })

  it('Enter opens the first row when Down was pressed on an empty list', async () => {
    let resolve!: (v: unknown) => void
    fsListFiles.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    openDialog()
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    resolve(listing(['a.ts', 'b.ts']))
    await waitFor(() => expect(rows()).toHaveLength(2))
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile.mock.calls[0][0].name).toBe('a.ts')
  })

  it('clamps the selection when a refresh shortens the list', async () => {
    filesCache.set('h1:s1', listing(['a', 'b', 'c', 'd', 'e']) as never)
    let resolve!: (v: unknown) => void
    fsListFiles.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    openDialog()
    for (let i = 0; i < 3; i++) fireEvent.keyDown(input(), { key: 'ArrowDown' })
    resolve(listing(['a', 'b']))
    await waitFor(() => expect(rows()).toHaveLength(2))
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile.mock.calls[0][0].name).toBe('b')
  })

  it('points aria-activedescendant at the selected option', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts', 'b.ts']))
    openDialog()
    await waitFor(() => expect(rows()).toHaveLength(2))
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    const selected = screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')!
    expect(selected.id).toBeTruthy()
    expect(input().getAttribute('aria-activedescendant')).toBe(selected.id)
    expect(new Set(screen.getAllByRole('option').map((o) => o.id)).size).toBe(2)
  })

  it('keeps the workspace captured at open when the active workspace changes before Enter', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts']))
    useQuickOpenStore.getState().open({ ...target, sourceWorkspaceId: 'ws-A' })
    render(<QuickOpenDialog />)
    await waitFor(() => expect(rows()).toHaveLength(1))
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-B' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile.mock.calls[0][2].sourceWorkspaceId).toBe('ws-A')
  })

  it('bolds exactly the matched characters of a path with an emoji', async () => {
    fsListFiles.mockResolvedValue(listing(['😀/ab.ts']))
    openDialog()
    await waitFor(() => expect(rows()).toHaveLength(1))
    fireEvent.change(input(), { target: { value: 'ab' } })
    await waitFor(() => expect(screen.getAllByRole('option')[0].querySelectorAll('b')).toHaveLength(2))
    expect([...screen.getAllByRole('option')[0].querySelectorAll('b')].map((b) => b.textContent)).toEqual(['a', 'b'])
  })
})
