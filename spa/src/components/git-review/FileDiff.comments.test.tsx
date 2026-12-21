import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitFileContent, GitStatus } from '../../lib/git-review/api'
import { changesKey, clearAllChanges, refreshChanges, setDiffView, toggleChangesFile } from '../../lib/git-review/changes-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { FileDiff } from './FileDiff'

const statusMock = vi.hoisted(() => vi.fn())
const fileMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: statusMock, fetchGitFile: fileMock }))

type Fn = (e?: unknown) => void
interface Zone { afterLineNumber: number; heightInPx: number; domNode: HTMLElement; showInHiddenAreas?: boolean; suppressMouseDown?: boolean }
const fake = vi.hoisted(() => {
  const mkEditor = () => {
    const subs: Record<string, Set<Fn>> = {}
    const on = (name: string) => (fn: Fn) => { (subs[name] ??= new Set()).add(fn); return { dispose: () => subs[name].delete(fn) } }
    return {
      height: 100, subs, view: 'line 1', scrollLeft: 0, contentWidth: 500, position: { lineNumber: 1 },
      getContentHeight() { return this.height }, saveViewState() { return this.view }, restoreViewState: vi.fn(),
      onDidContentSizeChange: on('size'), onMouseMove: on('move'), onMouseLeave: on('leave'), onMouseDown: on('down'), onDidScrollChange: on('scroll'), onDidLayoutChange: on('layout'),
      getScrollLeft() { return this.scrollLeft }, scrollTop: 0, viewHeight: 400, getScrollTop() { return this.scrollTop }, setScrollTop: vi.fn(),
      getTopForLineNumber(line: number) { return (line - 1) * 20 }, getBottomForLineNumber(line: number) { return line * 20 },
      getLayoutInfo() { return { contentWidth: this.contentWidth, height: this.viewHeight } }, getPosition() { return this.position },
      focus: vi.fn(),
    }
  }
  const s = {
    orig: mkEditor(), mod: mkEditor(), diffSubs: new Set<Fn>(), log: [] as string[], zones: new Map<number, Zone>(), nextZone: 1,
    decorations: [] as unknown[], actions: [] as Array<{ id: string; label: string; run: (ed: unknown) => void }>, root: null as null | HTMLElement,
  }
  return { s, mkEditor }
})
vi.mock('../editor/monaco-lazy', async () => {
  const { useEffect } = await import('react')
  return {
    DiffEditor: (props: Record<string, unknown>) => {
      useEffect(() => {
        const mod = fake.s.mod as unknown as Record<string, unknown>
        mod.changeViewZones = (cb: (a: unknown) => void) => cb({
          addZone: (z: Zone) => { const id = fake.s.nextZone++; fake.s.zones.set(id, z); z.domNode.style.display = 'none'; fake.s.root?.appendChild(z.domNode); fake.s.log.push(`add:${z.afterLineNumber}`); return String(id) },
          removeZone: (id: string) => { const z = fake.s.zones.get(Number(id)); z?.domNode.remove(); fake.s.zones.delete(Number(id)); fake.s.log.push('remove') },
          layoutZone: (id: string) => { fake.s.log.push(`layout:${fake.s.zones.get(Number(id))?.heightInPx}`) },
        })
        mod.createDecorationsCollection = () => ({ set: (d: unknown[]) => { fake.s.decorations = d }, clear: () => { fake.s.decorations = [] } })
        mod.addAction = (a: { id: string; label: string; run: (ed: unknown) => void }) => { fake.s.actions.push(a); return { dispose: () => { fake.s.actions = fake.s.actions.filter((x) => x !== a) } } }
        fake.s.mod.restoreViewState.mockImplementation(() => { fake.s.log.push('restore') })
        ;(props.onMount as (d: unknown) => void)({
          getModel: () => ({ original: { dispose: () => {} }, modified: { dispose: () => {} } }),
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
const S = 's'
const K = changesKey('p', conversationBinding('h', S))
const MODIFIED = 'one\ntwo\nthree\nfour\nfive'
const status = (st: GitStatus['files'][number]['status'] = 'modified'): GitStatus => ({ root: '/r', branch: 'b', scope: 'uncommitted', rev: 'r1', files: [{ path: 'a.go', status: st, added: 1, removed: 1 }], truncated: false })
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
const emitDiff = () => act(() => { [...fake.s.diffSubs].forEach((f) => f()) })
const fire = (ed: ReturnType<typeof fake.mkEditor>, name: string, e?: unknown) => act(() => { [...(ed.subs[name] ?? [])].forEach((f) => f(e)) })
const st = () => useReviewCommentsStore.getState()
const list = () => st().byConversation[S]?.comments ?? []
const zoneAt = (line: number) => [...fake.s.zones.values()].find((z) => z.afterLineNumber === line)

let viewport: HTMLElement
let heightOf: (el: HTMLElement) => number
let roCallbacks: Array<() => void>

async function open(content: GitFileContent, st0: GitStatus['files'][number]['status'] = 'modified') {
  statusMock.mockResolvedValue(status(st0))
  fileMock.mockResolvedValue(content)
  refreshChanges(K, 'h', S); await flush()
  toggleChangesFile(K, 'h', S, 'a.go'); await flush()
}
const text = (modified = MODIFIED): GitFileContent => ({ path: 'a.go', kind: 'text', original: 'x', modified })
function mount() {
  viewport = document.createElement('div')
  viewport.setAttribute('data-diff-viewport', '')
  document.body.appendChild(viewport)
  fake.s.root = document.body.appendChild(document.createElement('div'))
  return render(<FileDiff memoryKey={K} path="a.go" />, { container: viewport.appendChild(document.createElement('div')) })
}
/** A comment saved on the given line (its text is the line's text in MODIFIED). */
function saved(line: number, body = 'fix this', lineText = MODIFIED.split('\n')[line - 1]): string {
  const id = st().open(S, 'a.go', line, lineText)
  st().setDraft(S, id, body)
  st().save(S, id)
  return id
}

beforeEach(() => {
  cleanup(); clearAllChanges(); statusMock.mockReset(); fileMock.mockReset(); localStorage.clear()
  useReviewCommentsStore.setState({ byConversation: {} })
  fake.s.orig = fake.mkEditor(); fake.s.mod = fake.mkEditor(); fake.s.diffSubs = new Set(); fake.s.log = []; fake.s.zones = new Map(); fake.s.nextZone = 1
  fake.s.decorations = []; fake.s.actions = []
  // no layout in jsdom: an element is as tall as 20px per card in it, and 0 when it or an ancestor is display:none (as in a browser)
  heightOf = (el) => { for (let n: HTMLElement | null = el; n; n = n.parentElement) if (n.style.display === 'none') return 0; return el.querySelectorAll('[data-testid="comment-card"]').length * 20 }
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return heightOf(this) })
  roCallbacks = []
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { roCallbacks.push(cb) } observe() {} unobserve() {} disconnect() {} })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); viewport?.remove(); fake.s.root?.remove() })

describe('where the cards are', () => {
  it('one zone per commented line, under that line, drawn in the hidden areas too; the cards are in it', async () => {
    saved(3, 'on three'); saved(5, 'on five')
    await open(text())
    mount(); emitDiff()
    expect([...fake.s.zones.values()].map((z) => [z.afterLineNumber, z.showInHiddenAreas, z.suppressMouseDown]).sort()).toEqual([[3, true, true], [5, true, true]])
    expect(zoneAt(3)!.domNode).toHaveTextContent('on three')
    expect(zoneAt(5)!.domNode).toHaveTextContent('on five')
    expect(zoneAt(3)!.domNode.style.zIndex).not.toBe('')
  })

  it('two comments on one line share a zone', async () => {
    saved(2, 'first'); saved(2, 'second')
    await open(text())
    mount(); emitDiff()
    expect(fake.s.zones.size).toBe(1)
    expect(zoneAt(2)!.domNode).toHaveTextContent('first')
    expect(zoneAt(2)!.domNode).toHaveTextContent('second')
    expect(zoneAt(2)!.heightInPx).toBe(40)
  })

  it('a comment whose line moved is shown on the new line; one that is gone has no zone', async () => {
    saved(1, 'moved', 'three'); saved(2, 'gone', 'not in the file')
    await open(text())
    mount(); emitDiff()
    expect([...fake.s.zones.values()].map((z) => z.afterLineNumber)).toEqual([3])
  })

  it('other files\' comments and other conversations\' are not drawn', async () => {
    const id = st().open(S, 'other.go', 2, 'two'); st().setDraft(S, id, 'x'); st().save(S, id)
    const id2 = st().open('s2', 'a.go', 2, 'two'); st().setDraft('s2', id2, 'x'); st().save('s2', id2)
    await open(text())
    mount(); emitDiff()
    expect(fake.s.zones.size).toBe(0)
  })
})

describe('the order of one update', () => {
  it('the zones go in, the cards are drawn and measured, then the place goes back: once, in that order', async () => {
    saved(3, 'on three')
    await open(text())
    setDiffView(K, 'a.go', 'line 100' as never)
    mount()
    fake.s.log = []
    emitDiff()
    expect(fake.s.log).toEqual(['add:3', 'layout:20', 'restore'])
    emitDiff()
    expect(fake.s.log).toEqual(['add:3', 'layout:20', 'restore']) // later updates keep the zone and the place
  })

  it('new content moves the zone to the new line before the place goes back', async () => {
    saved(3, 'on three')
    await open(text())
    mount(); emitDiff()
    fake.s.log = []
    fileMock.mockResolvedValue(text('zero\n' + MODIFIED))
    refreshChanges(K, 'h', S); await flush()
    expect(fake.s.log).toEqual([]) // nothing is moved before the editor has the new text
    emitDiff()
    expect(fake.s.log).toEqual(['remove', 'add:4', 'layout:20', 'restore'])
  })
})

describe('after that', () => {
  it('opening a card adds its zone at its height; typing that wraps makes the zone taller; neither moves the place', async () => {
    await open(text())
    mount(); emitDiff()
    fake.s.log = []
    act(() => { st().open(S, 'a.go', 2, 'two') })
    expect(fake.s.log).toEqual(['add:2', 'layout:20'])
    expect(screen.getByRole('textbox', { hidden: true })).toHaveFocus()
    heightOf = () => 56
    act(() => { st().setDraft(S, list()[0].id, 'a\nb\nc') })
    expect(fake.s.log).toEqual(['add:2', 'layout:20', 'layout:56'])
    expect(fake.s.mod.restoreViewState).not.toHaveBeenCalled()
  })

  it('deleting the last card on a line takes its zone away', async () => {
    const id = saved(3)
    await open(text())
    mount(); emitDiff()
    act(() => st().remove(S, id))
    expect(fake.s.zones.size).toBe(0)
  })

  it('a card that wraps differently after a resize (the observer) gives its zone the new height', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    const before = fake.s.log.length
    heightOf = () => 90
    act(() => roCallbacks.forEach((cb) => cb()))
    expect(fake.s.log.slice(before)).toEqual(['layout:90'])
    expect(zoneAt(3)!.heightInPx).toBe(90)
  })
})

describe('heights while Monaco hides zones', () => {
  it('a zone just placed (Monaco added it hidden) gets its real height, and is hidden again as it was', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    expect(zoneAt(3)!.heightInPx).toBe(20)
    expect(zoneAt(3)!.domNode.style.display).toBe('none')
  })

  it('a zone scrolled out of view (hidden, then the observer fires) keeps its height', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    const before = fake.s.log.length
    zoneAt(3)!.domNode.style.display = 'none'
    act(() => roCallbacks.forEach((cb) => cb()))
    expect([zoneAt(3)!.heightInPx, fake.s.log.length]).toEqual([20, before])
    expect(zoneAt(3)!.domNode.style.display).toBe('none')
  })

  it('a hidden tab (everything above display:none) measures 0 and changes nothing', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    const before = fake.s.log.length
    fake.s.root!.style.display = 'none'
    act(() => roCallbacks.forEach((cb) => cb()))
    expect([zoneAt(3)!.heightInPx, fake.s.log.length]).toEqual([20, before])
    expect(fake.s.root!.style.display).toBe('none')
  })
})

describe('a new card at the bottom of the view', () => {
  const click = (line: number) => { const el = document.createElement('div'); el.className = 'review-add-line'; fire(fake.s.mod, 'down', { target: { position: { lineNumber: line }, element: el } }) }

  it('scrolls just enough to show the whole card', async () => {
    await open(text())
    mount(); emitDiff()
    fake.s.mod.viewHeight = 90 // line 4 ends at 80, the card is 20 tall: 100
    fake.s.mod.scrollTop = 5
    click(4)
    expect(fake.s.mod.setScrollTop).toHaveBeenCalledWith(10)
  })

  it('does not scroll when it already shows', async () => {
    await open(text())
    mount(); emitDiff()
    click(2)
    expect(fake.s.mod.setScrollTop).not.toHaveBeenCalled()
  })

  it('the place going back after an update, or a card that was already there, does not scroll', async () => {
    saved(5)
    await open(text())
    fake.s.mod.viewHeight = 10
    mount(); emitDiff(); emitDiff()
    expect(fake.s.mod.setScrollTop).not.toHaveBeenCalled()
  })
})

describe('the plus', () => {
  const at = (n: number, element: Element | null = null) => fire(fake.s.mod, 'move', { target: { position: { lineNumber: n }, element } })
  const lineDeco = () => (fake.s.decorations as Array<{ range: { startLineNumber: number }; options: { linesDecorationsClassName: string } }>)

  it('shows in the line decoration column of the hovered line, and goes when the pointer leaves', async () => {
    await open(text())
    mount(); emitDiff()
    at(2)
    expect(lineDeco().map((d) => [d.range.startLineNumber, d.options.linesDecorationsClassName])).toEqual([[2, 'review-add-line']])
    at(4)
    expect(lineDeco().map((d) => d.range.startLineNumber)).toEqual([4])
    fire(fake.s.mod, 'leave')
    expect(lineDeco()).toEqual([])
  })

  it('is not drawn over a card', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    at(3, zoneAt(3)!.domNode)
    expect(lineDeco()).toEqual([])
  })

  it('a click on it opens a card on that line, with the line\'s text, and focuses it', async () => {
    await open(text())
    mount(); emitDiff()
    const el = document.createElement('div'); el.className = 'cldr review-add-line'
    fire(fake.s.mod, 'down', { target: { position: { lineNumber: 4 }, element: el } })
    expect(list()).toMatchObject([{ path: 'a.go', line: 4, lineText: 'four', body: '', draft: '' }])
    expect(zoneAt(4)).toBeDefined()
    expect(screen.getByRole('textbox', { hidden: true })).toHaveFocus()
  })

  it('a click anywhere else opens nothing', async () => {
    await open(text())
    mount(); emitDiff()
    fire(fake.s.mod, 'down', { target: { position: { lineNumber: 4 }, element: document.createElement('div') } })
    expect(list()).toEqual([])
  })

  it('the context menu has "add comment", which works on the cursor\'s line', async () => {
    await open(text())
    mount(); emitDiff()
    expect(fake.s.actions).toHaveLength(1)
    expect(fake.s.actions[0].label).toBe(t('changes.comment.add'))
    fake.s.mod.position = { lineNumber: 5 }
    act(() => fake.s.actions[0].run(fake.s.mod))
    expect(list()).toMatchObject([{ line: 5, lineText: 'five', draft: '' }])
  })

  it('follows the file while it is open: deleted takes the menu entry away, back again returns it', async () => {
    await open(text())
    mount(); emitDiff()
    expect(fake.s.actions).toHaveLength(1)
    statusMock.mockResolvedValue(status('deleted')); fileMock.mockResolvedValue({ path: 'a.go', kind: 'text', original: MODIFIED, modified: '' })
    refreshChanges(K, 'h', S); await flush()
    expect(fake.s.actions).toHaveLength(0)
    statusMock.mockResolvedValue(status('modified')); fileMock.mockResolvedValue(text())
    refreshChanges(K, 'h', S); await flush()
    expect(fake.s.actions).toHaveLength(1)
  })

  it('a deleted file has no modified side to comment on: no plus, no menu entry', async () => {
    await open({ path: 'a.go', kind: 'text', original: 'x', modified: '' }, 'deleted')
    mount(); emitDiff()
    at(1)
    expect(lineDeco()).toEqual([])
    expect(fake.s.actions).toEqual([])
  })
})

describe('the card inside the editor', () => {
  it('keys, pointer and clicks in the card do not reach the editor around it', async () => {
    saved(3); st().edit(S, list()[0].id)
    await open(text())
    mount(); emitDiff()
    const seen = vi.fn()
    for (const ev of ['keydown', 'keyup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown']) fake.s.root!.addEventListener(ev, seen)
    const box = screen.getByRole('textbox', { hidden: true })
    fireEvent.keyDown(box, { key: 'a' }); fireEvent.keyUp(box, { key: 'a' })
    for (const ev of ['mouseDown', 'mouseUp', 'click', 'doubleClick', 'contextMenu', 'pointerDown'] as const) fireEvent[ev](box)
    expect(seen).not.toHaveBeenCalled()
  })

  it('Esc and Enter give the focus back to the editor', async () => {
    await open(text())
    mount(); emitDiff()
    act(() => { st().open(S, 'a.go', 2, 'two') })
    fireEvent.keyDown(screen.getByRole('textbox', { hidden: true }), { key: 'Escape' })
    expect(fake.s.mod.focus).toHaveBeenCalledTimes(1)
  })

  it('stays as wide as the editor\'s text area and does not run off with a horizontal scroll', async () => {
    saved(3)
    await open(text())
    mount(); emitDiff()
    const inner = zoneAt(3)!.domNode.firstElementChild as HTMLElement
    expect([inner.style.width, inner.style.transform]).toEqual(['500px', 'translateX(0px)'])
    fake.s.mod.scrollLeft = 120
    fire(fake.s.mod, 'scroll')
    expect(inner.style.transform).toBe('translateX(120px)')
    fake.s.mod.contentWidth = 300
    fire(fake.s.mod, 'layout')
    expect(inner.style.width).toBe('300px')
  })
})

describe('closing', () => {
  it('takes its zones away before the texts go, and lets go of every listener', async () => {
    saved(3)
    await open(text())
    const { unmount } = mount(); emitDiff()
    fake.s.log = []
    unmount()
    expect(fake.s.log).toEqual(['remove', 'model null'])
    const left = [...Object.values(fake.s.mod.subs), ...Object.values(fake.s.orig.subs)].reduce((n, set) => n + set.size, 0)
    expect([left, fake.s.actions.length, fake.s.decorations.length]).toEqual([0, 0, 0])
  })
})
