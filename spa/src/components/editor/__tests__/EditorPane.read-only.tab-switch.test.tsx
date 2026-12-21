// Regression (CLAUDE.md tab-hosted checklist): a read-only buffer survives switching to another tab and back.
// The pane really unmounts (keepAliveCount 0), so this mounts the real TabContent.
import { act, render, screen, waitFor, cleanup } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TabContent } from '../../TabContent'
import { EditorPane } from '../EditorPane'
import { registerModule, clearModuleRegistry } from '../../../lib/module-registry'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useUISettingsStore } from '../../../stores/useUISettingsStore'
import { createTab } from '../../../types/tab'
import type { Tab } from '../../../types/tab'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { monacoPropsSpy } from './editor-pane-mocks'

vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))

const PATH = '/work/report.docx'
const editorTab: Tab = { ...createTab({ kind: 'editor', source: { type: 'inapp' }, filePath: PATH }), id: 't-editor' }
// Editor tabs are "light" (kept alive); nine other tabs visited after it push it out of the pool, so the pane really unmounts.
const dashTabs: Tab[] = Array.from({ length: 9 }, (_, i) => ({ ...createTab({ kind: 'dashboard' }), id: `t-dash-${i}` }))
const key = bufferKey({ type: 'inapp' }, PATH)

beforeEach(() => {
  cleanup(); clearModuleRegistry(); vi.clearAllMocks()
  useEditorStore.getState().clearAllBuffers()
  registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorPane }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
})

describe('a read-only buffer across tab switches', () => {
  it('is still the same read-only buffer, with Monaco readOnly, after switching away and back', async () => {
    useEditorStore.getState().openBuffer(key, 'lossy \uFFFD', { language: 'plaintext', readOnly: true })
    const all = [editorTab, ...dashTabs]
    // The unmount cleanup asks the real tab store whether the pane still exists; without it the buffer would be released.
    useTabStore.setState({ tabs: Object.fromEntries(all.map((t) => [t.id, t])), tabOrder: all.map((t) => t.id), activeTabId: editorTab.id, visitHistory: [] })
    const { rerender } = render(<TabContent activeTab={editorTab} allTabs={all} />)
    await waitFor(() => expect(monacoPropsSpy).toHaveBeenCalled())

    for (const tab of dashTabs) rerender(<TabContent activeTab={tab} allTabs={all} />)
    expect(screen.queryByTestId('monaco-wrapper')).toBeNull()

    monacoPropsSpy.mockClear()
    await act(async () => { rerender(<TabContent activeTab={editorTab} allTabs={all} />) })
    await waitFor(() => expect(monacoPropsSpy).toHaveBeenCalled())
    expect((monacoPropsSpy.mock.calls.at(-1)?.[0] as { readOnly?: boolean }).readOnly).toBe(true)
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ readOnly: true, content: 'lossy \uFFFD' })
  })
})
