// The first save of an untitled document only creates the file: it is conditional on the name still being free.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createUntitledPane, getBufferKey, renderEditorPane, resetEditorPaneStores, registerTabPane } from './editor-pane-harness'
import { getFsBackendMock } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { createFakeDisk } from '../../../lib/__tests__/editor-fake-disk'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))

const NEXT = '/buffer/Untitled.txt'
const oldKey = getBufferKey('untitled:Untitled')

async function firstSave() {
  const disk = createFakeDisk('new')
  getFsBackendMock.mockReturnValue(disk.backend)
  const pane = createUntitledPane('Untitled', '.txt', 'pane-untitled-save')
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(useEditorStore.getState().buffers[oldKey]).toBeDefined())
  act(() => useEditorStore.getState().updateContent(oldKey, 'first'))
  fireEvent.click(screen.getByTitle('Save (⌘S)'))
  return disk
}
const confirm = () => fireEvent.keyDown(screen.getByDisplayValue('Untitled.txt'), { key: 'Enter' })

describe('first save of an untitled document', () => {
  beforeEach(() => { resetEditorPaneStores(); useUndoToast.setState({ toast: null, notice: null }) })

  it('asks for a file that does not exist yet', async () => {
    const disk = await firstSave()
    confirm()
    await waitFor(() => expect(disk.text(NEXT)).toBe('first'))
    expect(disk.writes[0].expect).toEqual({ missing: true })
  })

  it('someone creating the name after the check is not written over: the popover warns and the document stays untitled', async () => {
    const disk = await firstSave()
    disk.hooks.write = () => disk.set(NEXT, 'theirs')
    confirm()
    await waitFor(() => expect(screen.getByText('File already exists')).toBeInTheDocument())
    expect(disk.text(NEXT)).toBe('theirs')
    expect(useEditorStore.getState().buffers[oldKey]).toMatchObject({ content: 'first', isDirty: true })
    expect(useEditorStore.getState().buffers[getBufferKey(NEXT)]).toBeUndefined()
    expect(useUndoToast.getState().toast).toBeNull()
  })
})
