// EditorPane + the real MonacoWrapper over a fake Monaco model: after an external change turns the file's line endings into the other kind,
// the bytes a save writes are exactly the bytes the disk holds (plus, optionally, a keystroke) - never the old line endings.
import { act, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createBackend, createPane, getBufferKey, registerTabPane, renderEditorPane, resetEditorPaneStores } from './editor-pane-harness'
import { getFsBackendMock } from './editor-pane-mocks'
import { FakeModel } from './fake-monaco-model'
import { EditorPane } from '../EditorPane'
import { useEditorStore } from '../../../stores/useEditorStore'

const models = vi.hoisted(() => new Map<string, unknown>())
const saveAction = vi.hoisted(() => ({ run: null as null | (() => void | Promise<void>) }))
const fakeMonaco = vi.hoisted(() => ({
  KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 },
  Uri: { parse: (p: string) => ({ path: p }) },
  editor: { defineTheme: () => {}, getModel: (uri: { path: string }) => (models.get(uri.path) ?? null) as never },
}))

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  mocks.fsBackendActual.current = actual
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../monaco-lazy', async () => {
  const { useEffect } = await import('react')
  const { useFakeMonacoEditor } = await import('./fake-monaco-model')
  return {
    Editor: function MonacoEditorMock(props: Record<string, unknown>) {
      useFakeMonacoEditor(props, models, true)
      useEffect(() => {
        ;(props.beforeMount as (m: typeof fakeMonaco) => void)(fakeMonaco)
        ;(props.onMount as (e: unknown, m: typeof fakeMonaco) => void)(
          {
            addAction: (a: { run: () => void | Promise<void> }) => { saveAction.run = a.run },
            onDidChangeCursorPosition: () => {}, restoreViewState: () => {}, saveViewState: () => null, focus: () => {},
          }, fakeMonaco)
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
      }, [])
      return <div />
    },
  }
})
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))

const PATH = '/notes/eol.txt'
const enc = (s: string) => new TextEncoder().encode(s)
const stat = (size: number, mtime: number) => ({ isFile: true, isDirectory: false, size, mtime })

// Opens with `a`, reloads (isActive off then on re-reads the disk) once the disk holds `b`; returns the model and the backend.
async function openThenReload(a: string, b: string) {
  const backend = createBackend()
  backend.read.mockResolvedValueOnce(enc(a)).mockResolvedValue(enc(b))
  backend.write.mockResolvedValue(undefined)
  backend.stat.mockResolvedValueOnce(stat(a.length, 1)).mockResolvedValue(stat(b.length, 2))
  getFsBackendMock.mockReturnValue(backend)
  const pane = createPane(PATH)
  registerTabPane(pane)
  const key = getBufferKey(PATH)
  const { rerender } = renderEditorPane(pane, false)
  await waitFor(() => expect(useEditorStore.getState().buffers[key]).toBeDefined())
  rerender(<EditorPane pane={pane} isActive />)
  await waitFor(() => expect(useEditorStore.getState().buffers[key].content).toBe(b))
  const model = models.get(useEditorStore.getState().buffers[key].modelId) as FakeModel
  return { backend, model, key }
}

const save = () => act(async () => { await saveAction.run?.() })

describe('EditorPane — reload that changes the line endings, then save', () => {
  beforeEach(() => {
    resetEditorPaneStores()
    models.clear()
    saveAction.run = null
  })

  const dirs = [
    ['CRLF to LF', 'a\r\nb\r\n', 'x\ny\n', /\r\n/],
    ['LF to CRLF', 'a\nb\n', 'x\r\ny\r\n', /(?<!\r)\n/],
  ] as const

  // A clean buffer's save is a deliberate no-op ("unchanged"), so nothing may be written and the model must already hold the disk's text.
  it.each(dirs)('%s: the reload is clean, writes nothing, and the model holds the disk text', async (_name, a, b) => {
    const { backend, key, model } = await openThenReload(a, b)
    await save()
    expect(backend.write).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[key].isDirty).toBe(false)
    expect(model.getValue()).toBe(b)
  })

  it.each(dirs)('%s: a keystroke then save writes the new endings only', async (_name, a, b, aEol) => {
    const { backend, model } = await openThenReload(a, b)
    act(() => model.type('z'))
    await save()
    const bytes = backend.write.mock.calls[0][1] as Uint8Array
    expect(Array.from(bytes)).toEqual(Array.from(enc('z' + b)))
    const written = new TextDecoder().decode(bytes)
    expect(written).not.toMatch(aEol)
  })
})
