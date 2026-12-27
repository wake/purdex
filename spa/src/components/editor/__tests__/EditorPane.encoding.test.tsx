// EditorPane — text decoding on load / reload and encoding on save: a BOM survives a save, and bytes that are not
// UTF-8 text never become an editable buffer.
import { act, screen, waitFor } from '@testing-library/react'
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
import { editorStatusBarMock, getFsBackendMock } from './editor-pane-mocks'
import { EditorPane } from '../EditorPane'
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

const BOM_A = new Uint8Array([0xef, 0xbb, 0xbf, 0x61])
const LATIN1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9])
const stat = (size: number, mtime: number) => ({ isFile: true, isDirectory: false, size, mtime })

describe('EditorPane — encoding', () => {
  beforeEach(resetEditorPaneStores)

  it('keeps the BOM of a file when it is saved after an edit (A7)', async () => {
    const pane = createPane('/notes/bom.txt', 'pane-bom')
    const backend = createBackend()
    backend.read.mockResolvedValue(BOM_A)
    backend.write.mockResolvedValue(undefined)
    backend.stat.mockResolvedValue(stat(4, 1))
    getFsBackendMock.mockReturnValue(backend)
    registerTabPane(pane)
    renderEditorPane(pane)
    const key = getBufferKey('/notes/bom.txt')
    await waitFor(() => expect(useEditorStore.getState().buffers[key]).toMatchObject({ content: 'a', encoding: 'utf8-bom' }))

    act(() => useEditorStore.getState().updateContent(key, 'ab'))
    await pressCmdS()

    const written = backend.write.mock.calls[0][1] as Uint8Array
    expect(Array.from(written)).toEqual([0xef, 0xbb, 0xbf, 0x61, 0x62])
  })

  it('tells the status bar a file mixes line endings, and which one a save will keep', async () => {
    const pane = createPane('/notes/mixed.txt', 'pane-mixed')
    const backend = createBackend()
    backend.read.mockResolvedValue(new TextEncoder().encode('a\r\nb\nc\n'))
    backend.stat.mockResolvedValue(stat(8, 1))
    getFsBackendMock.mockReturnValue(backend)
    registerTabPane(pane)
    renderEditorPane(pane)
    await waitFor(() => expect(editorStatusBarMock).toHaveBeenLastCalledWith(expect.objectContaining({ sourceMixedEol: 'lf' })))
  })

  it('refuses to open bytes that are not UTF-8 text and shows why (A6)', async () => {
    const pane = createPane('/notes/latin1.txt', 'pane-latin1')
    const backend = createBackend()
    backend.read.mockResolvedValue(LATIN1)
    backend.stat.mockResolvedValue(stat(4, 1))
    getFsBackendMock.mockReturnValue(backend)
    registerTabPane(pane)
    renderEditorPane(pane)

    await waitFor(() => expect(screen.getByTestId('unsupported-file')).toBeInTheDocument())
    expect(screen.queryByTestId('editor-load-error')).toBeNull()
    expect(useEditorStore.getState().buffers[getBufferKey('/notes/latin1.txt')]).toBeUndefined()
  })

  it('leaves the buffer untouched when an external change turns the file into non-text', async () => {
    const backend = createBackend()
    backend.read
      .mockResolvedValueOnce(new TextEncoder().encode('hello'))
      .mockResolvedValueOnce(LATIN1)
    backend.stat.mockResolvedValueOnce(stat(5, 1)).mockResolvedValueOnce(stat(4, 2))
    getFsBackendMock.mockReturnValue(backend)
    const key = getBufferKey('/notes/turns-binary.txt')

    const { rerender } = renderEditorPane(createPane('/notes/turns-binary.txt'), false)
    await waitFor(() => expect(useEditorStore.getState().buffers[key]).toBeDefined())
    rerender(<EditorPane pane={createPane('/notes/turns-binary.txt')} isActive />)
    await waitFor(() => expect(backend.read).toHaveBeenCalledTimes(2))

    expect(useEditorStore.getState().buffers[key]).toMatchObject({
      content: 'hello', savedContent: 'hello', isDirty: false, lastStat: { mtime: 1, size: 5 },
    })
  })
})
