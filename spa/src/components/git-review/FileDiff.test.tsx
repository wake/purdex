import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitFileContent, GitStatus } from '../../lib/git-review/api'
import { changesKey, clearAllChanges, readChanges, refreshChanges, setDiffHeight, setDiffView, toggleChangesFile } from '../../lib/git-review/changes-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { FileDiff } from './FileDiff'

const statusMock = vi.hoisted(() => vi.fn())
const fileMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: statusMock, fetchGitFile: fileMock }))

type Fn = (e?: unknown) => void
const fake = vi.hoisted(() => {
  const mkEditor = () => {
    const subs: Record<string, Set<Fn>> = {}
    const on = (name: string) => (fn: Fn) => { (subs[name] ??= new Set()).add(fn); return { dispose: () => subs[name].delete(fn) } }
    return { height: 100, subs, getContentHeight() { return this.height }, view: 'line 1', saveViewState() { return this.view }, restoreViewState: vi.fn(), onDidContentSizeChange: on('size'),
      // what the comments hook asks of the modified editor; this file is about the height and the place
      onMouseMove: on('move'), onMouseLeave: on('leave'), onMouseDown: on('down'), onDidScrollChange: on('scroll'), onDidLayoutChange: on('layout'),
      getScrollLeft: () => 0, getLayoutInfo: () => ({ contentWidth: 500 }), changeViewZones: () => {}, createDecorationsCollection: () => ({ set() {}, clear() {} }), addAction: () => ({ dispose() {} }), focus() {} }
  }
  const s = { orig: mkEditor(), mod: mkEditor(), diffSubs: new Set<Fn>(), log: [] as string[], props: null as null | Record<string, unknown>, mounts: 0, renders: 0 }
  return { s, mkEditor }
})
vi.mock('../editor/monaco-lazy', async () => {
  const { useEffect } = await import('react')
  return {
    DiffEditor: (props: Record<string, unknown>) => {
      fake.s.props = props
      fake.s.renders++
      useEffect(() => {
        fake.s.mounts++
        ;(props.onMount as (d: unknown) => void)({
          getModel: () => ({ original: { dispose: () => fake.s.log.push('original disposed') }, modified: { dispose: () => fake.s.log.push('modified disposed') } }),
          setModel: (m: unknown) => fake.s.log.push(`model ${String(m)}`),
          getOriginalEditor: () => fake.s.orig, getModifiedEditor: () => fake.s.mod,
          onDidUpdateDiff: (fn: Fn) => { fake.s.diffSubs.add(fn); return { dispose: () => fake.s.diffSubs.delete(fn) } },
        })
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance, like the real editor
      }, [])
      return <div data-testid="monaco-diff" />
    },
  }
})

const t = (k: string) => useI18nStore.getState().t(k)
const K = changesKey('p', conversationBinding('h', 's'))
const status = (): GitStatus => ({ root: '/r', branch: 'b', scope: 'uncommitted', rev: 'r1', files: [{ path: 'a.go', status: 'modified', added: 1, removed: 1 }], truncated: false })
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
const emit = (ed: ReturnType<typeof fake.mkEditor>, name: 'size') => act(() => { [...(ed.subs[name] ?? [])].forEach((f) => f()) })
const emitDiff = () => act(() => { [...fake.s.diffSubs].forEach((f) => f()) })
const box = () => screen.getByTestId('monaco-diff').parentElement as HTMLElement

let viewport: HTMLElement
let viewportH = 600
let roCallbacks: Array<() => void>
let disconnected: number

async function open(content: GitFileContent) {
  statusMock.mockResolvedValue(status())
  fileMock.mockResolvedValue(content)
  refreshChanges(K, 'h', 's'); await flush()
  toggleChangesFile(K, 'h', 's', 'a.go'); await flush()
}
function mount() {
  viewport = document.createElement('div')
  viewport.setAttribute('data-diff-viewport', '')
  Object.defineProperty(viewport, 'clientHeight', { get: () => viewportH })
  document.body.appendChild(viewport)
  return render(<FileDiff memoryKey={K} path="a.go" />, { container: viewport.appendChild(document.createElement('div')) })
}

beforeEach(() => {
  cleanup(); clearAllChanges(); statusMock.mockReset(); fileMock.mockReset()
  fake.s.orig = fake.mkEditor(); fake.s.mod = fake.mkEditor(); fake.s.diffSubs = new Set(); fake.s.log = []; fake.s.mounts = 0
  viewportH = 600; roCallbacks = []; disconnected = 0
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { roCallbacks.push(cb) } observe() {} disconnect() { disconnected++ } })
})
afterEach(() => { vi.unstubAllGlobals(); viewport?.remove() })

describe('FileDiff', () => {
  it('draws the two sides with the language of the file name and the diff options', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    expect(fake.s.props).toMatchObject({ original: 'a', modified: 'b', language: 'go' })
    expect(fake.s.props?.options).toMatchObject({ hideUnchangedRegions: { enabled: true }, renderSideBySideInlineBreakpoint: 560, useInlineViewWhenSpaceIsLimited: true, scrollBeyondLastLine: false })
  })

  it.each(['binary', 'too_large', 'submodule'] as const)('%s is one line and no editor', async (kind) => {
    await open({ path: 'a.go', kind })
    mount()
    expect(screen.getByText(t(`changes.kind.${kind}`))).toBeInTheDocument()
    expect(screen.queryByTestId('monaco-diff')).toBeNull()
  })

  it('says what went wrong in one sentence', async () => {
    statusMock.mockResolvedValue(status()); fileMock.mockRejectedValue(Object.assign(new Error('x'), {}))
    refreshChanges(K, 'h', 's'); await flush()
    toggleChangesFile(K, 'h', 's', 'a.go'); await flush()
    mount()
    expect(screen.getByText(t('changes.error.offline'))).toBeInTheDocument()
  })

  it('the height is the larger content height, follows either editor, and stops at the visible height minus one row', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    expect(box().style.height).toBe('240px') // before any measure
    emitDiff()
    fake.s.orig.height = 300; fake.s.mod.height = 120
    emit(fake.s.orig, 'size')
    expect(box().style.height).toBe('300px')
    fake.s.mod.height = 450
    emit(fake.s.mod, 'size')
    expect(box().style.height).toBe('450px')
    fake.s.mod.height = 5000
    emit(fake.s.mod, 'size')
    expect(box().style.height).toBe('572px') // 600 - 28
    expect(readChanges(K)?.diffHeight).toBe(572)
  })

  it('a shorter panel shrinks it, measured by the observer', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    emitDiff()
    fake.s.mod.height = 5000
    emit(fake.s.mod, 'size')
    viewportH = 300
    act(() => roCallbacks.forEach((cb) => cb()))
    expect(box().style.height).toBe('272px')
  })

  it('a measure that finds the same height draws nothing again (no loop with the editor\'s own resize)', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    emitDiff()
    fake.s.mod.height = 200
    emit(fake.s.mod, 'size')
    const before = fake.s.renders
    for (let i = 0; i < 5; i++) emit(fake.s.mod, 'size')
    act(() => roCallbacks.forEach((cb) => cb()))
    expect(fake.s.renders).toBe(before)
  })

  it('leaving keeps the place, and it goes back only after the first diff is computed, once', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    const first = mount()
    emitDiff()
    fake.s.mod.view = 'line 100'
    first.unmount()
    fake.s.mod = fake.mkEditor()
    mount()
    expect(fake.s.mod.restoreViewState).not.toHaveBeenCalled()
    emitDiff()
    emitDiff()
    expect(fake.s.mod.restoreViewState.mock.calls).toEqual([['line 100']])
  })

  it('leaving before the diff is in keeps the place there was, not the top it had not moved from yet', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    setDiffView(K, 'a.go', 'line 100' as never)
    mount().unmount()
    expect(readChanges(K)?.diffView).toBe('line 100')
  })

  it('new content does not lose the place: taken before the editor gets it, put back after its diff', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    emitDiff()
    fake.s.mod.view = 'line 100'
    fileMock.mockResolvedValue({ path: 'a.go', kind: 'text', original: 'a', modified: 'c' })
    refreshChanges(K, 'h', 's'); await flush()
    expect(fake.s.props?.modified).toBe('c')
    fake.s.mod.view = 'line 1'
    emitDiff()
    expect(fake.s.mod.restoreViewState).toHaveBeenLastCalledWith('line 100')
  })

  it('a file that turns binary lets go of the editor it had', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    mount()
    fileMock.mockResolvedValue({ path: 'a.go', kind: 'binary' })
    refreshChanges(K, 'h', 's'); await flush()
    expect(screen.queryByTestId('monaco-diff')).toBeNull()
    expect([fake.s.diffSubs.size, disconnected]).toEqual([0, 1])
  })

  it('does not jump to the whole file\'s height before the diff is in and folds it, at first or on new content', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    setDiffHeight(K, 333)
    mount()
    fake.s.mod.height = 5000 // every line, nothing folded yet
    emit(fake.s.mod, 'size')
    expect([box().style.height, readChanges(K)?.diffHeight]).toEqual(['333px', 333])
    fake.s.mod.height = 380
    emitDiff()
    expect([box().style.height, readChanges(K)?.diffHeight]).toEqual(['380px', 380])
    fileMock.mockResolvedValue({ path: 'a.go', kind: 'text', original: 'a', modified: 'c' })
    refreshChanges(K, 'h', 's'); await flush()
    fake.s.mod.height = 5000
    emit(fake.s.mod, 'size')
    expect(box().style.height).toBe('380px')
  })

  it('starts from the remembered height', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    setDiffHeight(K, 333)
    mount()
    expect(box().style.height).toBe('333px')
  })

  it('takes the texts out of the editor before it frees them (Monaco throws when they go first)', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    const { unmount } = mount()
    unmount()
    expect(fake.s.log).toEqual(['model null', 'original disposed', 'modified disposed'])
  })

  it('goes unsubscribed on unmount', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'a', modified: 'b' })
    const { unmount } = mount()
    expect(fake.s.diffSubs.size).toBe(1)
    unmount()
    const left = [...Object.values(fake.s.orig.subs), ...Object.values(fake.s.mod.subs)].reduce((n, set) => n + set.size, 0)
    expect([fake.s.diffSubs.size, left]).toEqual([0, 0])
    expect(disconnected).toBe(1)
  })
})
