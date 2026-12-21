// EditorPane — a read-only buffer is the lossy view of a non-text file, so nothing
// may ever write it back: typing, ⌘S, rename and the external-change reload are all inert.
import { act, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  pressCmdS,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
} from './editor-pane-harness'
import { editorStatusBarMock, getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  mocks.fsBackendActual.current = actual
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({
  MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub,
}))
vi.mock('../DiffView', async () => ({
  DiffView: (await import('./editor-pane-mocks')).DiffViewStub,
}))
vi.mock('../EditorStatusBar', async () => ({
  EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub,
}))
vi.mock('../TiptapEditor', async () => ({
  TiptapEditor: (await import('./editor-pane-mocks')).TiptapEditorStub,
}))

function renderReadOnly(path = '/notes/archive.bin', language = 'plaintext') {
  const pane = createPane(path)
  const backend = createBackend()
  getFsBackendMock.mockReturnValue(backend)
  registerTabPane(pane)
  useEditorStore.getState().openBuffer(getBufferKey(path), 'lossy \uFFFD', { language, readOnly: true }, { mtime: 1, size: 9 })
  renderEditorPane(pane)
  return { backend, key: getBufferKey(path) }
}

describe('EditorPane read-only buffer', () => {
  beforeEach(resetEditorPaneStores)

  it('hands Monaco readOnly and tells the status bar', () => {
    renderReadOnly()
    expect((monacoPropsSpy.mock.calls.at(-1)?.[0] as { readOnly?: boolean }).readOnly).toBe(true)
    expect((editorStatusBarMock.mock.calls.at(-1)?.[0] as { readOnly?: boolean }).readOnly).toBe(true)
  })

  it('typing changes nothing and ⌘S never writes', async () => {
    const { backend, key } = renderReadOnly()
    const props = monacoPropsSpy.mock.calls.at(-1)?.[0] as { onChange: (v: string) => void }
    act(() => props.onChange('typed'))
    await pressCmdS()
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ content: 'lossy \uFFFD', isDirty: false })
    expect(backend.write).not.toHaveBeenCalled()
  })

  it('disables the save button and offers no rename', () => {
    renderReadOnly()
    expect(screen.getByTitle('Save (⌘S)')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'archive.bin' })).toBeNull()
  })

  it('stays in raw mode even for markdown', () => {
    renderReadOnly('/notes/odd.md', 'markdown')
    expect(screen.queryByTestId('tiptap-editor')).toBeNull()
    expect(screen.getByTestId('monaco-wrapper')).toBeInTheDocument()
  })

  it('skips the external-change check when its tab activates', () => {
    const { backend } = renderReadOnly()
    expect(backend.stat).not.toHaveBeenCalled()
    expect(backend.read).not.toHaveBeenCalled()
  })
})
