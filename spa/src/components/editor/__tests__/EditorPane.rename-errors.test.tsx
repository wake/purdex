// EditorPane — rename only proceeds when the pre-rename stat says the target is missing; any other stat failure
// is shown and stops the rename, because the daemon's rename overwrites an existing file.
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
} from './editor-pane-harness'
import { getFsBackendMock } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'
import { InAppBackend } from '../../../lib/fs-backend-inapp'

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

const fileStat = { isFile: true, isDirectory: false, size: 5, mtime: 1 }

async function renameTo(name: string, statOfTarget: () => Promise<unknown>) {
  const pane = createPane('/notes/old.md')
  const backend = createBackend()
  backend.read.mockResolvedValue(new TextEncoder().encode('hello'))
  backend.rename.mockResolvedValue(undefined)
  backend.stat.mockResolvedValueOnce(fileStat).mockImplementation(statOfTarget)
  getFsBackendMock.mockReturnValue(backend)
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey('/notes/old.md')]).toBeDefined())
  fireEvent.doubleClick(screen.getByText('old.md'))
  fireEvent.change(screen.getByDisplayValue('old.md'), { target: { value: name } })
  fireEvent.keyDown(screen.getByDisplayValue(name), { key: 'Enter' })
  return backend
}

describe('EditorPane — rename pre-check', () => {
  beforeEach(resetEditorPaneStores)

  it('does not rename when the stat is refused (403)', async () => {
    const backend = await renameTo('new.md', async () => { throw Object.assign(new Error('denied'), { status: 403, fsCode: 'permission_denied' }) })
    await waitFor(() => expect(screen.getByText(/permission/i)).toBeInTheDocument())
    expect(backend.rename).not.toHaveBeenCalled()
  })

  it('does not rename when the stat fails on the network', async () => {
    const backend = await renameTo('new.md', async () => { throw new TypeError('Failed to fetch') })
    await waitFor(() => expect(backend.stat).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    expect(backend.rename).not.toHaveBeenCalled()
  })

  it('renames when the stat says not found', async () => {
    const backend = await renameTo('new.md', async () => { throw Object.assign(new Error('nope'), { status: 404 }) })
    await waitFor(() => expect(backend.rename).toHaveBeenCalledWith('/notes/old.md', '/notes/new.md', expect.any(AbortSignal)))
  })

  it('renames a real In-App file (its not-found carries ENOENT)', async () => {
    const backend = new InAppBackend()
    await backend.write('/notes/inapp-old.md', new TextEncoder().encode('hello'))
    getFsBackendMock.mockReturnValue(backend)
    const pane = createPane('/notes/inapp-old.md')
    registerTabPane(pane)
    renderEditorPane(pane)
    await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey('/notes/inapp-old.md')]).toBeDefined())
    fireEvent.doubleClick(screen.getByText('inapp-old.md'))
    fireEvent.change(screen.getByDisplayValue('inapp-old.md'), { target: { value: 'inapp-new.md' } })
    fireEvent.keyDown(screen.getByDisplayValue('inapp-new.md'), { key: 'Enter' })
    await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey('/notes/inapp-new.md')]).toBeDefined())
    await expect(backend.stat('/notes/inapp-new.md')).resolves.toBeTruthy()
  })
})
