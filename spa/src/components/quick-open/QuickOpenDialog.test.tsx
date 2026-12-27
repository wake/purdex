import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'

const { fsListFiles, fsSearchContent, openFile } = vi.hoisted(() => ({ fsListFiles: vi.fn(), fsSearchContent: vi.fn(), openFile: vi.fn() }))
vi.mock('../../lib/file-open/fs-search', () => ({ fsListFiles, fsSearchContent }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: openFile }))

import { QuickOpenDialog } from './QuickOpenDialog'
import { useQuickOpenStore, filesCache, contentMemory } from '../../lib/quick-open/quick-open-store'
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
  contentMemory.clear()
  fsSearchContent.mockReset()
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

describe('QuickOpenDialog content mode', () => {
  const contentTarget = { ...target, mode: 'content' as const }
  const hit = (path: string, line: number, preview: string, column = 1) => ({ path, line, column, preview })
  const answer = (matches: ReturnType<typeof hit>[], truncated = false) => ({ root: '/proj', matches, truncated })
  const openContent = () => {
    useQuickOpenStore.getState().open(contentTarget)
    return render(<QuickOpenDialog />)
  }
  const type = async (value: string) => {
    fireEvent.change(input(), { target: { value } })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('sends nothing under 2 characters, and one request after the 250 ms pause', async () => {
    fsSearchContent.mockResolvedValue(answer([]))
    openContent()
    await type('a')
    expect(fsSearchContent).not.toHaveBeenCalled()
    fireEvent.change(input(), { target: { value: 'ab' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    fireEvent.change(input(), { target: { value: 'abc' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(249) })
    expect(fsSearchContent).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fsSearchContent).toHaveBeenCalledTimes(1)
    expect(fsSearchContent.mock.calls[0].slice(0, 4)).toEqual(['h1', 's1', 'abc', false])
    expect(fsListFiles).not.toHaveBeenCalled()
  })

  it('aborts the previous request when the input changes', async () => {
    const signals: AbortSignal[] = []
    fsSearchContent.mockImplementation((_h: string, _s: string, _t: string, _c: boolean, sig: AbortSignal) => { signals.push(sig); return new Promise(() => {}) })
    openContent()
    await type('ab')
    expect(signals[0].aborted).toBe(false)
    await type('abc')
    expect(signals[0].aborted).toBe(true)
    expect(signals).toHaveLength(2)
  })

  it('groups hits under their file; Down skips file rows; Enter opens with line and column', async () => {
    fsSearchContent.mockResolvedValue(answer([hit('src/a.ts', 3, 'foo here', 1), hit('src/a.ts', 9, 'a foo', 3), hit('b.md', 1, 'foo', 1)]))
    openContent()
    await type('foo')
    expect(screen.getByText('src/a.ts')).toBeTruthy()
    expect(screen.getByText('b.md')).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect([...screen.getAllByRole('option')[0].querySelectorAll('b')].map((b) => b.textContent)).toEqual(['foo'])
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile).toHaveBeenCalledWith(
      { name: 'a.ts', path: '/proj/src/a.ts', extension: 'ts', size: 0, isDirectory: false, line: 9, column: 3 },
      { type: 'daemon', hostId: 'h1' },
      { hostId: 'h1', cwd: '/proj', sessionCode: 's1', sourceWorkspaceId: 'ws1' },
    )
    expect(useQuickOpenStore.getState().target).toBeNull()
  })

  it('Down moves across the file boundary straight to the next hit', async () => {
    fsSearchContent.mockResolvedValue(answer([hit('a.ts', 1, 'foo'), hit('b.ts', 2, 'foo')]))
    openContent()
    await type('foo')
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile.mock.calls[0][0]).toMatchObject({ name: 'b.ts', line: 2 })
  })

  it('the Aa toggle sends caseSensitive', async () => {
    fsSearchContent.mockResolvedValue(answer([]))
    openContent()
    const aa = screen.getByRole('button', { name: 'Match case' })
    expect(aa.getAttribute('aria-pressed')).toBe('false')
    await type('Foo')
    fireEvent.click(aa)
    expect(aa.getAttribute('aria-pressed')).toBe('true')
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(fsSearchContent.mock.calls.at(-1)!.slice(2, 4)).toEqual(['Foo', true])
  })

  const optC = { metaKey: true, altKey: true, code: 'KeyC', key: 'ç' }

  it('Alt+Cmd+C toggles match case and the next request carries it', async () => {
    fsSearchContent.mockResolvedValue(answer([]))
    openContent()
    const aa = screen.getByRole('button', { name: 'Match case' })
    await type('Foo')
    fireEvent.keyDown(input(), optC)
    expect(aa.getAttribute('aria-pressed')).toBe('true')
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(fsSearchContent.mock.calls.at(-1)!.slice(2, 4)).toEqual(['Foo', true])
    fireEvent.keyDown(input(), optC)
    expect(aa.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(fsSearchContent.mock.calls.at(-1)!.slice(2, 4)).toEqual(['Foo', false])
  })

  it('holding Alt+Cmd+C toggles once: the key repeats are taken but change nothing', () => {
    openContent()
    const aa = screen.getByRole('button', { name: 'Match case' })
    fireEvent.keyDown(input(), optC)
    for (let i = 0; i < 3; i++) expect(fireEvent.keyDown(input(), { ...optC, repeat: true })).toBe(false)
    expect(aa.getAttribute('aria-pressed')).toBe('true')
  })

  it('Alt+Cmd+C does nothing in files mode', () => {
    fsListFiles.mockResolvedValue(listing(['a.ts']))
    useQuickOpenStore.getState().open({ ...target, mode: 'files' })
    render(<QuickOpenDialog />)
    expect(fireEvent.keyDown(input(), optC)).toBe(true)
    expect(screen.queryByRole('button', { name: 'Match case' })).toBeNull()
  })

  it('announces its shortcuts', () => {
    openContent()
    expect(screen.getByRole('button', { name: 'Match case' }).getAttribute('aria-keyshortcuts')).toBe('Alt+Meta+C')
    expect(screen.getByRole('button', { name: 'Match case' }).getAttribute('title')).toBe('Match case (⌥⌘C)')
    // Tab switches to the other mode: only the tab it would select carries it
    const shortcut = (name: string) => screen.getByRole('tab', { name }).getAttribute('aria-keyshortcuts')
    expect(shortcut('Files')).toBe('Tab')
    expect(shortcut('Content')).toBeNull()
  })

  it('a reopen shows the last results and query without asking again', async () => {
    fsSearchContent.mockResolvedValue(answer([hit('a.ts', 1, 'foo')]))
    const first = openContent()
    await type('foo')
    first.unmount()
    useQuickOpenStore.getState().close()
    openContent()
    expect(input().value).toBe('foo')
    expect(screen.getAllByRole('option')).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(fsSearchContent).toHaveBeenCalledTimes(1)
  })

  it('Tab switches between the two modes and keeps the input', async () => {
    fsListFiles.mockResolvedValue(listing(['foo.ts', 'bar.ts']))
    fsSearchContent.mockResolvedValue(answer([]))
    openContent()
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true'])
    await type('foo')
    fireEvent.keyDown(input(), { key: 'Tab' })
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(input().value).toBe('foo')
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(rows()).toEqual(['foo.ts'])
    fireEvent.keyDown(input(), { key: 'Tab' })
    expect(screen.getAllByRole('tab')[1].getAttribute('aria-selected')).toBe('true')
  })

  it('Tab does not move focus out of the dialog', () => {
    fsListFiles.mockResolvedValue(listing([]))
    openContent()
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    input().dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
  })

  it('says the results may be incomplete, or how many are listed at the cap', async () => {
    fsSearchContent.mockResolvedValue(answer([hit('a.ts', 1, 'foo')], true))
    openContent()
    await type('foo')
    expect(screen.getByText('Results may be incomplete')).toBeTruthy()
    fsSearchContent.mockResolvedValue(answer(Array.from({ length: 200 }, (_, i) => hit('a.ts', i + 1, 'foo')), true))
    await type('foo2')
    expect(screen.getByText('Only the first 200 are listed')).toBeTruthy()
  })

  it('shows an error with a retry', async () => {
    fsSearchContent.mockRejectedValueOnce(new Error('boom'))
    openContent()
    await type('foo')
    expect(screen.getByText("Couldn't search.")).toBeTruthy()
    fsSearchContent.mockResolvedValueOnce(answer([hit('a.ts', 1, 'foo')]))
    await act(async () => { fireEvent.click(screen.getByText('Retry')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('sends no request without fs.search.v2', async () => {
    caps([])
    openContent()
    expect(screen.getByText(/too old/)).toBeTruthy()
    expect(input().disabled).toBe(true)
  })

  it('hides the old hits and ignores Enter while a changed query is pending', async () => {
    fsSearchContent.mockResolvedValueOnce(answer([hit('a.ts', 1, 'foo')]))
    openContent()
    await type('foo')
    expect(rows()).toHaveLength(1)
    fsSearchContent.mockReturnValueOnce(new Promise(() => {}))
    fireEvent.change(input(), { target: { value: 'bar' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    fireEvent.keyDown(input(), { key: 'Enter' })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile).not.toHaveBeenCalled()
  })

  it('hides the old hits and ignores Enter while the Aa toggle is pending', async () => {
    fsSearchContent.mockResolvedValueOnce(answer([hit('a.ts', 1, 'foo')]))
    openContent()
    await type('foo')
    fsSearchContent.mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: 'Match case' }))
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(openFile).not.toHaveBeenCalled()
  })

  it('drops a late answer from an aborted request: not drawn, not remembered', async () => {
    let resolveOld!: (v: unknown) => void
    fsSearchContent.mockReturnValueOnce(new Promise((r) => { resolveOld = r }))
    fsSearchContent.mockReturnValueOnce(new Promise(() => {}))
    openContent()
    await type('foo')
    await type('bar')
    await act(async () => { resolveOld(answer([hit('a.ts', 1, 'foo')])) })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(contentMemory.get('h1:s1')?.query).toBe('bar')
    expect(contentMemory.get('h1:s1')?.result).toBeUndefined()
  })

  it('the mode tabs follow the ARIA tabs pattern', async () => {
    fsListFiles.mockResolvedValue(listing(['a.ts']))
    fsSearchContent.mockResolvedValue(answer([]))
    openContent()
    const [files, content] = screen.getAllByRole('tab')
    expect([files.tabIndex, content.tabIndex]).toEqual([-1, 0])
    const panel = screen.getByRole('tabpanel')
    expect(content.getAttribute('aria-controls')).toBe(panel.id)
    expect(files.getAttribute('aria-controls')).toBe(panel.id)
    expect(panel.getAttribute('aria-labelledby')).toBe(content.id)
    fireEvent.keyDown(content, { key: 'ArrowLeft' })
    const now = screen.getAllByRole('tab')
    expect(now.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect([now[0].tabIndex, now[1].tabIndex]).toEqual([0, -1])
    expect(document.activeElement).toBe(now[0])
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(now[0].id)
    fireEvent.keyDown(now[0], { key: 'End' })
    expect(document.activeElement).toBe(screen.getAllByRole('tab')[1])
    fireEvent.keyDown(screen.getAllByRole('tab')[1], { key: 'Home' })
    expect(document.activeElement).toBe(screen.getAllByRole('tab')[0])
    fireEvent.keyDown(screen.getAllByRole('tab')[0], { key: 'ArrowRight' })
    expect(screen.getAllByRole('tab')[1].getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(screen.getAllByRole('tab')[1])
  })
})
