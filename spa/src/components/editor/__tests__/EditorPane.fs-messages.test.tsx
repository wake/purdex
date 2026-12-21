// A write that the host refuses with `changed` / `missing` (a create that lost a race, even without a precondition) or never answers is told to the user in words.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
  renderUntitled,
} from './editor-pane-harness'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUndoToast } from '../../../stores/useUndoToast'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))

const PATH = '/notes/a.txt'
const refused = (fsCode: string) => Object.assign(new Error('daemon sentence'), { fsCode, status: 409 })
const toast = () => useUndoToast.getState().toast?.message ?? ''
const press = () => (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave()

async function mountDirty() {
  const backend = createBackend()
  backend.read.mockResolvedValue(new TextEncoder().encode('old'))
  backend.stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 3, mtime: 1 })
  getFsBackendMock.mockReturnValue(backend)
  const pane = createPane(PATH, 'pane-msg')
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey(PATH)]).toBeDefined())
  act(() => useEditorStore.getState().updateContent(getBufferKey(PATH), 'new'))
  return backend
}

describe('what the user is told when the host refuses', () => {
  beforeEach(() => { resetEditorPaneStores(); useUndoToast.setState({ toast: null }) })

  it.each([
    ['changed', 'The file on disk just changed, so nothing was saved.'],
    ['missing', 'The file is no longer on disk, so nothing was saved.'],
    ['timeout', 'The host did not respond, so it is unclear whether this finished.'],
  ])('a save refused with %s says so and stays dirty', async (code, text) => {
    const backend = await mountDirty()
    backend.write.mockRejectedValue(refused(code))
    await act(async () => { await press() })
    expect(toast()).toContain(text)
    expect(useEditorStore.getState().buffers[getBufferKey(PATH)].isDirty).toBe(true)
  })

  it('the first save of a new file that lost the race to another process says so', async () => {
    const backend = await renderUntitled('pane-msg-untitled')
    backend.write.mockRejectedValueOnce(refused('changed'))
    act(() => useEditorStore.getState().updateContent(getBufferKey('untitled:Untitled'), 'text'))
    fireEvent.click(screen.getByTitle('Save (⌘S)'))
    fireEvent.keyDown(screen.getByDisplayValue('Untitled.txt'), { key: 'Enter' })
    await waitFor(() => expect(screen.getByText('File already exists')).toBeInTheDocument())
    expect(toast()).toBe('')
  })

  it('a rename that the host refuses with missing shows it in the popover', async () => {
    const backend = await mountDirty()
    backend.stat.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404 }))
    backend.rename.mockRejectedValueOnce(refused('missing'))
    fireEvent.doubleClick(screen.getByText('a.txt'))
    fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
    fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' })
    await waitFor(() => expect(screen.getByText('The file is no longer on disk, so nothing was saved.')).toBeInTheDocument())
  })
})
