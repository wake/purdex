// EditorPane — a file that is not UTF-8 text (or is over the read limit) gets the
// UnsupportedFileView instead of a buffer: read-only open and download.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
} from './editor-pane-harness'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'
import { EditorPane } from '../EditorPane'

const triggerDownload = vi.hoisted(() => vi.fn())
vi.mock('../../../lib/download-file', () => ({ triggerDownload }))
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

const PATH = '/work/report.docx'
const BINARY = new Uint8Array([0x50, 0x4b, 0x00, 0xff, 0xfe, 0x41])
const tooLarge = () => Object.assign(new Error('file too large'), { status: 413, fsCode: 'too_large' })

function setup(readImpl?: (...args: unknown[]) => Promise<Uint8Array>) {
  const pane = createPane(PATH)
  const backend = createBackend()
  backend.read.mockImplementation(readImpl ?? (async () => BINARY))
  backend.stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 2048, mtime: 1 })
  getFsBackendMock.mockReturnValue(backend)
  registerTabPane(pane)
  view = renderEditorPane(pane)
  return backend
}
let view: ReturnType<typeof renderEditorPane>
const openBtn = () => screen.getByTestId('unsupported-open-read-only')
const downloadBtn = () => screen.getByTestId('unsupported-download')

describe('EditorPane unsupported file', () => {
  beforeEach(() => { resetEditorPaneStores(); triggerDownload.mockReset() })

  it('shows name, size and the two actions for a non-text file, and builds no buffer', async () => {
    setup()
    const view = await screen.findByTestId('unsupported-file')
    expect(view).toHaveTextContent('report.docx')
    expect(view).toHaveTextContent('6 B')
    expect(screen.queryByTestId('editor-load-error')).toBeNull()
    expect(useEditorStore.getState().buffers[getBufferKey(PATH)]).toBeUndefined()
  })

  it('takes a 413 into the same view and asks stat for the size', async () => {
    const backend = setup(async () => { throw tooLarge() })
    const view = await screen.findByTestId('unsupported-file')
    await waitFor(() => expect(view).toHaveTextContent('2.0 KB'))
    expect(backend.stat).toHaveBeenCalledWith(PATH)
  })

  it('keeps name and working buttons when the size stat fails', async () => {
    const backend = setup(async () => { throw tooLarge() })
    backend.stat.mockRejectedValue(new Error('boom'))
    const view = await screen.findByTestId('unsupported-file')
    await waitFor(() => expect(backend.stat).toHaveBeenCalled())
    expect(view).toHaveTextContent('report.docx')
    expect(openBtn()).toBeEnabled()
    expect(downloadBtn()).toBeEnabled()
  })

  it('opens read-only from a head read, decoded loosely, with Monaco readOnly', async () => {
    const backend = setup()
    await screen.findByTestId('unsupported-file')
    fireEvent.click(openBtn())

    await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey(PATH)]).toBeDefined())
    expect(backend.read).toHaveBeenLastCalledWith(PATH, undefined, { head: true })
    const buf = useEditorStore.getState().buffers[getBufferKey(PATH)]
    expect(buf).toMatchObject({ readOnly: true, isDirty: false })
    expect(buf.content).toContain('\uFFFD')
    await waitFor(() => expect((monacoPropsSpy.mock.calls.at(-1)?.[0] as { readOnly?: boolean }).readOnly).toBe(true))
    expect(backend.write).not.toHaveBeenCalled()
  })

  it('downloads the backend blob as it is, without reading the file again', async () => {
    const backend = setup()
    const whole = new Blob([BINARY])
    const readBlob = vi.fn(async () => whole)
    Object.assign(backend, { readBlob })
    await screen.findByTestId('unsupported-file')
    fireEvent.click(downloadBtn())

    await waitFor(() => expect(triggerDownload).toHaveBeenCalledTimes(1))
    expect(readBlob).toHaveBeenCalledWith(PATH)
    expect(backend.read).toHaveBeenCalledTimes(1)
    const [blob, name] = triggerDownload.mock.calls[0] as [Blob, string]
    expect(name).toBe('report.docx')
    expect(blob).toBe(whole)
  })

  it('shows why a download or a read-only open failed', async () => {
    const backend = setup()
    await screen.findByTestId('unsupported-file')
    backend.read.mockRejectedValue(Object.assign(new Error('nope'), { fsCode: 'permission_denied' }))

    fireEvent.click(downloadBtn())
    expect(await screen.findByTestId('unsupported-error')).toHaveTextContent(/permission/i)
    expect(triggerDownload).not.toHaveBeenCalled()

    backend.read.mockRejectedValue(Object.assign(new Error('gone'), { fsCode: 'not_found' }))
    fireEvent.click(openBtn())
    await waitFor(() => expect(screen.getByTestId('unsupported-error')).toHaveTextContent(/not found|exist/i))
    expect(useEditorStore.getState().buffers[getBufferKey(PATH)]).toBeUndefined()
  })

  it.each([
    ['closed', () => view.unmount()],
    ['moved to another file', () => view.rerender(<EditorPane pane={createPane('/work/other.docx')} isActive />)],
  ])('leaves no read-only buffer behind when the pane was %s during the read', async (_name, leave) => {
    const backend = setup()
    await screen.findByTestId('unsupported-file')
    let finish!: (bytes: Uint8Array) => void
    backend.read.mockImplementationOnce(() => new Promise<Uint8Array>((r) => { finish = r }))
    fireEvent.click(openBtn())
    leave()
    await act(async () => { finish(BINARY) })
    expect(useEditorStore.getState().buffers[getBufferKey(PATH)]).toBeUndefined()
  })
})
