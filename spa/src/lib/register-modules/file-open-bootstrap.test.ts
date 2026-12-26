import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  __resetFileOpenBootstrap,
  openFileAsBufferDirect,
  resolveOpenContextCwdFromSessions,
  tryOpenFileForTerminalLink,
} from './file-open-bootstrap'
import type { FileInfo } from '../../types/fs'
import { useSessionStore } from '../../stores/useSessionStore'
import { useTabStore } from '../../stores/useTabStore'
import { useHostStore } from '../../stores/useHostStore'
import { useWorkspaceStore } from '../../features/workspace/store'
import { useEditorSettingsStore, DEFAULT_EDITOR_SETTINGS } from '../../stores/useEditorSettingsStore'
import { __disposeFileNotFoundPopupForTests } from '../file-open'
import { getPrimaryPane } from '../pane-tree'
import { peekReveal, clearAllReveals } from '../editor-reveal'

// We exercise the layer 2 expand wiring by spying on global fetch — same
// approach fs-search.test.ts uses: the session search builds a session-cwd
// root and returns matches newest first.

beforeEach(() => {
  __resetFileOpenBootstrap()
  __disposeFileNotFoundPopupForTests()
  useHostStore.setState({
    activeHostId: 'h1',
    hostOrder: ['h1'],
    getDaemonBase: () => 'http://daemon',
    getAuthHeaders: () => ({}),
    hosts: { h1: { id: 'h1', name: 'h1', ip: '127.0.0.1', port: 7860, order: 0 } },
  })
  useSessionStore.setState({
    sessions: { h1: [{ code: 'sess1', cwd: '/sess/cwd', name: 'a', mode: 'terminal', tabName: '' } as never] },
    activeHostId: 'h1',
    activeCode: 'sess1',
  })
  useWorkspaceStore.setState({
    workspaces: [
      {
        id: 'w1',
        name: 'w',
        tabs: [],
        activeTabId: null,
      },
    ],
    activeWorkspaceId: 'w1',
  })
  useEditorSettingsStore.setState({
    ...DEFAULT_EDITOR_SETTINGS,
    popupOnMissingFile: true,
    autoSearchLayer1: true,
  })
})

afterEach(() => {
  __disposeFileNotFoundPopupForTests()
  __resetFileOpenBootstrap()
})

describe('resolveOpenContextCwdFromSessions', () => {
  it('returns session.cwd for known sessionCode', () => {
    expect(resolveOpenContextCwdFromSessions('h1', 'sess1')).toBe('/sess/cwd')
  })

  it('returns null when sessionCode missing', () => {
    expect(resolveOpenContextCwdFromSessions('h1')).toBe(null)
  })

  it('returns null when host not in store', () => {
    expect(resolveOpenContextCwdFromSessions('hX', 'sess1')).toBe(null)
  })

  it('returns null when session-code not found on host', () => {
    expect(resolveOpenContextCwdFromSessions('h1', 'unknown')).toBe(null)
  })
})

describe('wrong-host guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a file whose host is gone never gets stat-ed on the active host', async () => {
    // The open pipeline builds its backend with `createDaemonBackendForHost`,
    // bypassing `getFsBackend`'s resolver guard. Without the guard inside that
    // helper, `getDaemonBase` answers an unknown host with the ACTIVE host's
    // base — so hostA would happily vouch for a path that belongs to hostX.
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ size: 1, mtime: 0, isFile: true, isDirectory: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchSpy)

    const file: FileInfo = {
      path: '/remote/a.md',
      name: 'a.md',
      extension: 'md',
      size: 0,
      isDirectory: false,
    }

    await expect(
      tryOpenFileForTerminalLink(
        file,
        { type: 'daemon', hostId: 'hX' },
        { hostId: 'hX', cwd: '/', sourceWorkspaceId: 'w1' },
      ),
    ).rejects.toThrow(/hX/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('layer 2 expand search wiring', () => {
  it('layer 2 (session-cwd) succeeds with matches sorted by mtime', async () => {
    globalThis.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { roots: { kind: string; sessionCode?: string }[] }
      expect(body.roots[0].kind).toBe('session-cwd')
      expect(body.roots[0].sessionCode).toBe('sess1')
      return new Response(
        JSON.stringify({
          matches: [
            { path: '/old/foo.go', modTime: '2026-04-25T00:00:00Z', sizeBytes: 1, root: '/' },
            { path: '/new/foo.go', modTime: '2026-04-27T00:00:00Z', sizeBytes: 1, root: '/' },
          ],
          partial: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as never

    const { fsSearchByCapability } = await import('../file-open')
    const matches = await fsSearchByCapability('h1', 'foo.go', [
      { kind: 'session-cwd', sessionCode: 'sess1' },
    ])
    expect(matches.map((m) => m.path)).toEqual(['/new/foo.go', '/old/foo.go'])
  })
})

describe('opening a file no opener claims', () => {
  const zip: FileInfo = { path: '/work/a.zip', name: 'a.zip', extension: 'zip', size: 1, isDirectory: false }
  const ctx = { hostId: 'h1', cwd: '/', sourceWorkspaceId: 'w1' }
  const source = { type: 'daemon', hostId: 'h1' } as const

  beforeEach(async () => {
    const { clearAllForHmr, registerFileOpener } = await import('../file-opener-registry')
    const { roleForExtension } = await import('../file-extension-roles')
    clearAllForHmr()
    // Same match rule as the editor module's text opener (importing the module itself drags in Monaco).
    registerFileOpener({
      id: 'monaco-editor', label: 'Text Editor', icon: 'File', priority: 'default', ownerModuleId: 'editor',
      match: (file) => !file.isDirectory && roleForExtension(file.extension) === 'text',
      createContent: (src, file) => ({ kind: 'editor', source: src, filePath: file.path }),
    })
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  })

  it('falls back to the text editor, which shows its unsupported-file view', () => {
    openFileAsBufferDirect(zip, source, ctx)
    const contents = Object.values(useTabStore.getState().tabs).map((t) => (t.layout as { pane: { content: unknown } }).pane.content)
    expect(contents).toEqual([{ kind: 'editor', source, filePath: '/work/a.zip' }])
  })

  it('also covers a file with no extension at all', () => {
    openFileAsBufferDirect({ ...zip, path: '/work/Makefile2', name: 'Makefile2', extension: '' }, source, ctx)
    expect(Object.keys(useTabStore.getState().tabs)).toHaveLength(1)
  })

  it('still ignores a directory', () => {
    openFileAsBufferDirect({ ...zip, path: '/work/dir', name: 'dir', extension: '', isDirectory: true }, source, ctx)
    expect(Object.keys(useTabStore.getState().tabs)).toHaveLength(0)
  })
})

describe('opening a file at a line', () => {
  const ctx = { hostId: 'h1', cwd: '/', sourceWorkspaceId: 'w1' }
  const source = { type: 'daemon', hostId: 'h1' } as const
  const file: FileInfo = { path: '/work/a.ts', name: 'a.ts', extension: 'ts', size: 0, isDirectory: false }

  beforeEach(async () => {
    const { clearAllForHmr, registerFileOpener } = await import('../file-opener-registry')
    clearAllForHmr()
    registerFileOpener({
      id: 'monaco-editor', label: 'Text Editor', icon: 'File', priority: 'default', ownerModuleId: 'editor',
      match: () => true,
      createContent: (src, f) => ({ kind: 'editor', source: src, filePath: f.path }),
    })
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
    clearAllReveals()
  })

  const primaryPaneId = () => getPrimaryPane(useTabStore.getState().tabs[useTabStore.getState().activeTabId!].layout).id

  it('asks the primary pane of the opened tab to scroll there', () => {
    openFileAsBufferDirect({ ...file, line: 40, column: 5 }, source, ctx)
    expect(peekReveal(primaryPaneId())).toEqual({ line: 40, column: 5 })
  })

  it('defaults the column to 1, and targets the existing tab when the file is already open', () => {
    openFileAsBufferDirect(file, source, ctx)
    const before = primaryPaneId()
    expect(peekReveal(before)).toBeUndefined()
    openFileAsBufferDirect({ ...file, line: 40 }, source, ctx)
    expect(Object.keys(useTabStore.getState().tabs)).toHaveLength(1)
    expect(peekReveal(before)).toEqual({ line: 40, column: 1 })
  })
})
