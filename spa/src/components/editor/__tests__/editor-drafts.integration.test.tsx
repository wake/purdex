// Unsaved text survives a restart (spec 5.3). Real TabContent / EditorPane / stores / draft box (fake IndexedDB, fake locks).
import { act, render, waitFor, cleanup, screen, fireEvent } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { TabContent } from '../../TabContent'
import { EditorPane } from '../EditorPane'
import { registerModule, clearModuleRegistry } from '../../../lib/module-registry'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useUISettingsStore } from '../../../stores/useUISettingsStore'
import { useWorkspaceStore } from '../../../features/workspace/store'
import { createTab } from '../../../types/tab'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createFakeDisk, type DiskMode } from '../../../lib/__tests__/editor-fake-disk'
import { FakeLockManager, navigatorWithLocks } from '../../../lib/storage/__tests__/fake-web-locks'
import { openDraftBox, type EditorDraft } from '../../../lib/editor-drafts'
import { flushEditorDrafts, startEditorDrafts, takeEditorDraft } from '../../../lib/editor-draft-sync'
import { closeTab, moveTabOut } from '../../../lib/tab-lifecycle'
import { closeAllIDB } from '../../../lib/storage/idb'
import { getFsBackendMock } from './editor-pane-mocks'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))
vi.mock('../DiffView', () => ({ DiffView: () => <div data-testid="diff-view" /> }))

const SRC = { type: 'daemon' as const, hostId: 'h1' }
const P = '/w/a.txt'
const key = bufferKey(SRC, P)
const BASE = 'on disk'
const MINE = 'typed but never saved'
const THEIRS = 'someone else wrote this'
const editorTab = { ...createTab({ kind: 'editor', source: SRC, filePath: P }), id: 't-editor' }
const UNTITLED_PATH = 'untitled:Untitled'
const untitledKey = bufferKey(SRC, UNTITLED_PATH)
const untitledTab = { ...createTab({ kind: 'editor', source: SRC, filePath: UNTITLED_PATH, untitled: { name: 'Untitled', suggestedExtension: '.txt', hasBeenRenamed: false } }), id: 't-untitled' }

function Host() {
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  return <TabContent activeTab={activeTabId ? tabs[activeTabId] ?? null : null} allTabs={Object.values(tabs)} />
}

const banner = () => screen.queryByTestId('editor-conflict-banner')
const buf = (k = key) => useEditorStore.getState().buffers[k]
const type = (text: string, k = key) => act(() => useEditorStore.getState().updateContent(k, text))
const tick = () => new Promise<void>((r) => { const id = setInterval(() => { clearInterval(id); r() }, 0) })

let stop: (() => void) | undefined
let n = 0
const startWindow = () => { stop = startEditorDrafts(openDraftBox(`w${++n}`)) }
/** Stop, unmount, forget every buffer, start as another window, show the tab again. */
async function restart(tabId = editorTab.id) {
  await act(async () => { await flushEditorDrafts() })
  stop?.()
  cleanup()
  useEditorStore.setState({ buffers: {}, paneStates: {} })
  startWindow()
  useTabStore.setState({ activeTabId: tabId })
  render(<Host />)
}
async function open(mode: DiskMode, tab = editorTab, k = key) {
  const disk = createFakeDisk(mode)
  disk.set(P, BASE)
  getFsBackendMock.mockReturnValue(disk.backend)
  useTabStore.setState({ tabs: { [tab.id]: tab }, tabOrder: [tab.id], activeTabId: tab.id, visitHistory: [] })
  render(<Host />)
  await waitFor(() => expect(buf(k)).toBeDefined())
  return disk
}

beforeEach(async () => {
  cleanup(); clearModuleRegistry(); vi.clearAllMocks()
  vi.stubGlobal('navigator', navigatorWithLocks(new FakeLockManager()))
  useEditorStore.getState().clearAllBuffers()
  registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorPane }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useWorkspaceStore.getState().reset()
  for (const t of [editorTab, untitledTab]) useWorkspaceStore.getState().insertTab(t.id, useWorkspaceStore.getState().activeWorkspaceId ?? '')
  useTabStore.setState({ tabs: { [editorTab.id]: editorTab, [untitledTab.id]: untitledTab }, tabOrder: [editorTab.id, untitledTab.id], activeTabId: editorTab.id, visitHistory: [] })
  startWindow()
})

afterEach(async () => {
  stop?.(); stop = undefined
  cleanup()
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  await tick()
  await closeAllIDB()
  indexedDB.deleteDatabase('pdx-editor-drafts')
})

describe.each<DiskMode>(['new', 'plain'])('a restart with unsaved text (%s)', (mode) => {
  it('brings the typed text back, dirty, with the disk as the base and no banner', async () => {
    await open(mode)
    type(MINE)
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true }))
    expect(banner()).toBeNull()
  })

  it('the disk changed meanwhile: dirty with the changed banner; reloading drops the draft for good', async () => {
    const disk = await open(mode)
    const based = buf().lastStat
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    disk.set(P, THEIRS)
    await restart()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
    expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true, conflict: { kind: 'changed', disk: { text: THEIRS } } })
    // The baseline is the version the draft was made from, the banner's is the disk's: swapped, the next look would call the conflict settled.
    expect(buf().lastStat).toEqual(based)
    expect(buf().conflict).toMatchObject({ meta: { mtime: disk.meta(P).mtime, size: disk.meta(P).size } })
    fireEvent.click(screen.getByTestId('conflict-reload'))
    await waitFor(() => expect(buf()).toMatchObject({ content: THEIRS, isDirty: false }))
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: THEIRS, isDirty: false }))
    expect(banner()).toBeNull()
  })
})

describe('a restart, other cases', () => {
  it('the disk already has my text: clean, and the draft is gone', async () => {
    const disk = await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    disk.set(P, MINE)
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: false }))
    disk.set(P, THEIRS) // a draft left behind would now come back as a conflict
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: THEIRS, isDirty: false }))
    expect(banner()).toBeNull()
  })

  it('the file is gone: dirty with the deleted banner', async () => {
    const disk = await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    disk.remove(P)
    await restart()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    expect(buf()).toMatchObject({ content: MINE, isDirty: true })
  })

  it('the file is gone and nothing was left unsaved: the load error, as without drafts', async () => {
    getFsBackendMock.mockReturnValue(createFakeDisk('new').backend)
    render(<Host />)
    await waitFor(() => expect(screen.getByTestId('editor-load-error')).toBeTruthy())
    expect(buf()).toBeUndefined()
  })

  it('an unreachable host shows the load error and keeps the draft for the retry', async () => {
    const disk = await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    disk.failures.read = Object.assign(new Error('down'), { fsCode: 'timeout' })
    await restart()
    await waitFor(() => expect(screen.getByTestId('editor-load-error')).toBeTruthy())
    disk.failures.read = undefined
    fireEvent.click(screen.getByTestId('editor-load-error-retry'))
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: true }))
  })

  it('a save leaves nothing to bring back', async () => {
    await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() }) // the draft is there before the save, or its going away proves nothing
    act(() => useEditorStore.getState().markSaved(key))
    await restart()
    await waitFor(() => expect(buf()).toBeDefined())
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
  })

  it('the disk no longer holds text: dirty, with a banner that has nothing to compare', async () => {
    const disk = await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    disk.setBytes(P, new Uint8Array([0xff, 0xfe, 0x00, 0xd8]))
    await restart()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
    expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true, conflict: { kind: 'changed', disk: null } })
  })

  const aDraft = (over: Partial<EditorDraft> = {}): EditorDraft => ({ key, content: MINE, savedContent: BASE, encoding: 'utf8', lastStat: null, at: 1, ...over })
  let verdicts: boolean[] = []
  /** A window whose box finds what the test says and, like the real one, hands a draft over only if the caller takes it. */
  function windowWith(find: () => Promise<EditorDraft | undefined>, tab = editorTab) {
    const disk = createFakeDisk('new')
    disk.set(P, BASE)
    getFsBackendMock.mockReturnValue(disk.backend)
    stop?.()
    verdicts = []
    stop = startEditorDrafts({
      put: async () => {}, remove: async () => {}, handOver: async () => {}, close: () => {},
      take: async (_k, accept = () => true) => {
        const d = await find()
        if (!d) return undefined
        verdicts.push(accept(d))
        return verdicts.at(-1) ? d : undefined
      },
    })
    useTabStore.setState({ activeTabId: tab.id })
    return disk
  }

  it.each([
    ['a file on disk', editorTab, key, false],
    ['a file that is gone', editorTab, key, true],
    ['an untitled file', untitledTab, untitledKey, false],
  ])('%s opened and typed in while the draft was being fetched: what was typed stays', async (_n, tab, k, gone) => {
    let answer!: (d: EditorDraft) => void
    const asked = vi.fn(() => new Promise<EditorDraft | undefined>((r) => { answer = r }))
    const disk = windowWith(asked, tab)
    if (gone) disk.remove(P)
    render(<Host />)
    await waitFor(() => expect(asked).toHaveBeenCalled())
    act(() => {
      useEditorStore.getState().openBuffer(k, BASE, { language: 'plaintext' })
      useEditorStore.getState().updateContent(k, 'typed just now')
    })
    await act(async () => { answer(aDraft({ key: k, savedContent: 'older base' })); await tick() })
    expect(buf(k)).toMatchObject({ content: 'typed just now', savedContent: BASE })
    expect(buf(k).conflict).toBeUndefined()
    expect(verdicts).toEqual([false])
  })

  it('the pane left while the draft was being fetched: the draft is not taken', async () => {
    let answer!: (d: EditorDraft) => void
    const asked = vi.fn(() => new Promise<EditorDraft | undefined>((r) => { answer = r }))
    windowWith(asked)
    render(<Host />)
    await waitFor(() => expect(asked).toHaveBeenCalled())
    cleanup() // the pane is unmounted
    await act(async () => { answer(aDraft()); await tick() })
    expect(verdicts).toEqual([false])
    expect(buf()).toBeUndefined()
  })

  it('a draft not taken is not written over by what was typed meanwhile: it is offered the next time the file is opened', async () => {
    const gone = openDraftBox('w-gone')
    await gone.put({ key, content: MINE, savedContent: BASE, encoding: 'utf8', lastStat: null })
    gone.close()
    const disk = createFakeDisk('new')
    disk.set(P, BASE)
    getFsBackendMock.mockReturnValue(disk.backend)
    stop?.()
    const real = openDraftBox('w-now')
    let letGo!: () => void
    const held = new Promise<void>((r) => { letGo = r })
    const asked = vi.fn()
    stop = startEditorDrafts({ ...real, take: async (k, accept) => { asked(); await held; return real.take(k, accept) } })
    render(<Host />)
    await waitFor(() => expect(asked).toHaveBeenCalled())
    act(() => {
      useEditorStore.getState().openBuffer(key, BASE, { language: 'plaintext' }, disk.meta(P))
      useEditorStore.getState().updateContent(key, 'typed just now')
    })
    await act(async () => { letGo(); await tick(); await flushEditorDrafts() }) // what was typed is now this window's draft
    act(() => useEditorStore.getState().closeBuffer(key)) // and is given up
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true }))
  })

  it.each([
    ['text on disk', undefined],
    ['not text on disk', 'changed'],
    ['gone from disk', 'deleted'],
  ])('the claim failing after the draft was shown leaves it on screen (%s)', async (what, shown) => {
    stop?.()
    const disk = createFakeDisk('new')
    if (what === 'text on disk') disk.set(P, BASE)
    if (what === 'not text on disk') disk.setBytes(P, new Uint8Array([0xff, 0xfe, 0x00, 0xd8]))
    getFsBackendMock.mockReturnValue(disk.backend)
    stop = startEditorDrafts({
      put: async () => {}, remove: async () => {}, handOver: async () => {}, close: () => {},
      take: async (_k, accept) => { accept?.(aDraft()); throw new Error('the transaction did not commit') },
    })
    render(<Host />)
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: true }))
    await act(async () => { await tick() })
    expect(banner()?.dataset.conflict).toBe(shown)
    expect(screen.queryByTestId('unsupported-file')).toBeNull()
    expect(screen.queryByTestId('editor-load-error')).toBeNull()
  })

  it('a draft box that fails to answer: the file opens from the disk as if there were none', async () => {
    windowWith(() => Promise.reject(new Error('no database')))
    render(<Host />)
    await waitFor(() => expect(buf()).toMatchObject({ content: BASE, isDirty: false }))
    expect(screen.queryByTestId('editor-load-error')).toBeNull()
  })

  it.each([BASE, 'an older base'])('the buffer brought back is written as the draft was: its encoding, not the one just read (base: %s)', async (savedContent) => {
    windowWith(async () => aDraft({ encoding: 'utf8-bom', savedContent }))
    render(<Host />)
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, savedContent, encoding: 'utf8-bom' }))
  })

  it('closing the tab: cancel keeps the draft, confirm drops it', async () => {
    await open('new')
    type(MINE)
    await act(async () => { await flushEditorDrafts() })
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    act(() => closeTab(editorTab.id))
    expect(buf()).toBeDefined()
    await restart()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: true }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    act(() => closeTab(editorTab.id))
    await waitFor(() => expect(buf()).toBeUndefined())
    useTabStore.setState({ tabs: { [editorTab.id]: editorTab }, tabOrder: [editorTab.id] })
    await restart()
    await waitFor(() => expect(buf()).toBeDefined())
    expect(buf().isDirty).toBe(false)
  })

  it('an untitled file keeps its text', async () => {
    await open('new', untitledTab, untitledKey)
    type(MINE, untitledKey)
    await restart(untitledTab.id)
    await waitFor(() => expect(buf(untitledKey)).toMatchObject({ content: MINE, isDirty: true }))
  })

  it('a draft whose window is still open is left alone', async () => {
    const other = openDraftBox('w-other')
    await other.put({ key, content: MINE, savedContent: BASE, encoding: 'utf8', lastStat: null })
    await open('new')
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
    await expect(other.take(key)).resolves.toMatchObject({ content: MINE })
    other.close()
  })
})

describe('a tab moved to another window', () => {
  const aDraft = (over: Partial<Omit<EditorDraft, 'at'>> = {}): Omit<EditorDraft, 'at'> => ({ key, content: MINE, savedContent: BASE, encoding: 'utf8', lastStat: null, ...over })
  let source: ReturnType<typeof openDraftBox>
  afterEach(() => source?.close())
  /** The window the tab came from stays open (its box is not closed with the other window's). */
  function sourceWindow() {
    source = openDraftBox('w-src')
    stop?.()
    stop = startEditorDrafts({ ...source, close: () => {} })
  }
  /** What the other window starts from: its own box, nothing in memory, the tab shown. */
  function otherWindow() {
    stop?.()
    cleanup()
    useEditorStore.setState({ buffers: {}, paneStates: {} })
    startWindow()
    useTabStore.setState({ tabs: { [editorTab.id]: editorTab }, tabOrder: [editorTab.id], activeTabId: editorTab.id, visitHistory: [] })
  }

  it('typed, moved, opened in the other window: dirty with my text, no banner', async () => {
    sourceWindow()
    await open('new')
    type(MINE)
    await act(async () => { await expect(moveTabOut(editorTab.id, async () => {})).resolves.toBe(true) })
    expect(buf()).toBeUndefined()
    otherWindow()
    render(<Host />)
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true }))
    expect(banner()).toBeNull()
  })

  /** Done once this window's box has answered everything asked of it so far: the box answers in order, so a question of our own is a barrier. */
  const answered = () => act(async () => { await takeEditorDraft('-', () => false) })
  /** Whether the draft still waits, nobody's, for whoever opens the file next (asked from a third window, which declines it). */
  async function waits() {
    let found = false
    const probe = openDraftBox('w-probe')
    await probe.take(key, () => { found = true; return false })
    probe.close()
    return found
  }
  /** A window that already shows the file, and then the draft arrives from another one that stays open; the pane mounts again. `before`: done to the buffer first. `meanwhile`: done after the mount, before the box has answered. */
  async function arrives(draft: Omit<EditorDraft, 'at'>, { before, meanwhile }: { before?: () => void; meanwhile?: () => void } = {}) {
    await open('new')
    before?.()
    cleanup() // the pane is gone, the buffer stays
    source = openDraftBox('w-src')
    await source.handOver(draft)
    render(<Host />)
    meanwhile?.()
    await answered()
  }
  /** The file given up and opened again: what is left of the draft shows up. */
  async function reopened() {
    cleanup()
    act(() => useEditorStore.getState().closeBuffer(key))
    render(<Host />)
    await waitFor(() => expect(buf()).toBeDefined())
  }

  it('the other window already shows the file, clean: the draft is applied', async () => {
    await arrives(aDraft())
    expect(buf()).toMatchObject({ content: MINE, savedContent: BASE, isDirty: true })
    expect(await waits()).toBe(false)
  })

  it('the other window has unsaved text of its own: left alone, the draft is kept for the next opening', async () => {
    await arrives(aDraft(), { before: () => type('my own') })
    expect(buf()).toMatchObject({ content: 'my own', isDirty: true })
    expect(await waits()).toBe(true)
    await reopened()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: true }))
  })

  it('the draft was made from another version than the one shown: not applied, kept', async () => {
    await arrives(aDraft({ savedContent: 'an older base' }))
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
    expect(await waits()).toBe(true)
    await reopened()
    await waitFor(() => expect(buf()).toMatchObject({ content: MINE, isDirty: true }))
  })

  it('made under another encoding than the one shown: not applied, kept', async () => {
    await arrives(aDraft({ encoding: 'utf8-bom' }))
    expect(buf()).toMatchObject({ content: BASE, encoding: 'utf8', isDirty: false })
    expect(await waits()).toBe(true)
  })

  it('what is shown is already the text of the draft: it stays clean and the draft is dropped', async () => {
    await arrives(aDraft({ content: BASE, savedContent: 'an older base' }))
    await answered() // the drop
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
    stop?.(); stop = undefined // this window gone, a draft left in its own slot would wait too
    expect(await waits()).toBe(false)
  })

  it('typed into before the box answered: the typing stays, the draft is kept', async () => {
    await arrives(aDraft(), { meanwhile: () => type('my own') })
    expect(buf()).toMatchObject({ content: 'my own', isDirty: true })
    expect(await waits()).toBe(true)
  })

  it('the pane left before the box answered: not applied, kept', async () => {
    await arrives(aDraft(), { meanwhile: cleanup })
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
    expect(await waits()).toBe(true)
  })

  it('shown read-only: not applied, kept', async () => {
    await arrives(aDraft(), { before: () => act(() => useEditorStore.setState((s) => ({ buffers: { ...s.buffers, [key]: { ...s.buffers[key], readOnly: true } } }))) })
    expect(buf()).toMatchObject({ content: BASE, isDirty: false })
    expect(await waits()).toBe(true)
  })
})
