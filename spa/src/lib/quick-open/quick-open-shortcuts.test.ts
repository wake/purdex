import { describe, it, expect, beforeEach } from 'vitest'
import { getTabShortcutHandler } from '../tab-shortcut-registry'
import '../browser-shortcuts'
import { sessionForFile } from './quick-open-shortcuts'
import { useQuickOpenStore } from './quick-open-store'
import { useTabStore } from '../../stores/useTabStore'
import { useWorkspaceStore } from '../../features/workspace/store'
import { useSessionStore } from '../../stores/useSessionStore'
import type { Session } from '../host-api'
import type { Tab, Pane } from '../../types/tab'

const sess = (code: string, cwd: string) => ({ code, cwd }) as Session

describe('sessionForFile', () => {
  it('takes the longest ancestor cwd', () => {
    expect(sessionForFile([sess('a', '/a'), sess('b', '/a/b')], '/a/b/c.ts')?.code).toBe('b')
  })
  it('takes the longest ancestor cwd regardless of order', () => {
    expect(sessionForFile([sess('b', '/a/b'), sess('a', '/a')], '/a/b/c.ts')?.code).toBe('b')
  })
  it('does not count /a/bc as under /a/b', () => {
    expect(sessionForFile([sess('b', '/a/b')], '/a/bc/x.ts')).toBeUndefined()
  })
  it('is undefined with no sessions', () => {
    expect(sessionForFile(undefined, '/a/x')).toBeUndefined()
  })
})

describe('quick open shortcuts', () => {
  beforeEach(() => useQuickOpenStore.setState({ target: null }))

  const seed = (pane: Pane) => {
    const tab = { id: 't1', layout: { type: 'leaf', pane } } as unknown as Tab
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1' } as never)
    useWorkspaceStore.setState({ workspaces: [{ id: 'ws1', name: 'w', tabs: ['t1'] }], activeWorkspaceId: 'ws1' } as never)
    return tab
  }

  it('print on a session tab opens quick open for that host and session', () => {
    const pane = { id: 'p1', content: { kind: 'tmux-session', hostId: 'h1', sessionCode: 's1' } } as unknown as Pane
    getTabShortcutHandler('tmux-session', 'print')!(seed(pane), pane)
    expect(useQuickOpenStore.getState().target).toEqual({ hostId: 'h1', sessionCode: 's1', sourceWorkspaceId: 'ws1', mode: 'files' })
  })

  it('print on an editor tab uses the session whose cwd holds the file; none → nothing', () => {
    useSessionStore.setState({ sessions: { h1: [sess('s9', '/proj')] } } as never)
    const pane = { id: 'p1', content: { kind: 'editor', source: { type: 'daemon', hostId: 'h1' }, filePath: '/proj/a.ts' } } as unknown as Pane
    const tab = seed(pane)
    getTabShortcutHandler('editor', 'print')!(tab, pane)
    expect(useQuickOpenStore.getState().target?.sessionCode).toBe('s9')
    useQuickOpenStore.setState({ target: null })
    useSessionStore.setState({ sessions: { h1: [sess('s9', '/other')] } } as never)
    getTabShortcutHandler('editor', 'print')!(tab, pane)
    expect(useQuickOpenStore.getState().target).toBeNull()
  })

  it('the browser tab keeps its print handler', () => {
    expect(getTabShortcutHandler('browser', 'print')?.toString()).toContain('browserViewPrint')
  })
})
