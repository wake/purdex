import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MonacoWrapper } from './MonacoWrapper'
import { FakeModel } from './__tests__/fake-monaco-model'
import { useEditorStore } from '../../stores/useEditorStore'

const models = vi.hoisted(() => new Map<string, unknown>())
const fakeMonaco = vi.hoisted(() => ({
  KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 },
  Uri: { parse: (p: string) => ({ path: p }) },
  editor: { defineTheme: () => {}, getModel: (uri: { path: string }) => (models.get(uri.path) ?? null) as never },
}))

vi.mock('./monaco-lazy', async () => {
  const { useEffect } = await import('react')
  const { useFakeMonacoEditor } = await import('./__tests__/fake-monaco-model')
  return {
    Editor: function MonacoEditorMock(props: Record<string, unknown>) {
      useFakeMonacoEditor(props, models, true)
      useEffect(() => {
        ;(props.beforeMount as (m: typeof fakeMonaco) => void)(fakeMonaco)
        ;(props.onMount as (e: unknown, m: typeof fakeMonaco) => void)(
          { addAction: () => {}, onDidChangeCursorPosition: () => {}, restoreViewState: () => {}, saveViewState: () => null, focus: () => {} }, fakeMonaco)
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
      }, [])
      return <div />
    },
  }
})

const KEY = 'file:/a.txt'

// What EditorPane does: content and mixedEol from the store, edits back into updateContent.
function Harness() {
  const buf = useEditorStore((s) => s.buffers[KEY])
  return (
    <MonacoWrapper content={buf.content} language="plaintext" modelId={buf.modelId} isActive={true} mixedEol={buf.sourceMixedEol}
      initialViewState={null} onChange={(v) => useEditorStore.getState().updateContent(KEY, v)}
      onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />
  )
}

describe('reload that changes the line endings, then typing', () => {
  beforeEach(() => {
    models.clear()
    useEditorStore.getState().clearAllBuffers()
  })
  afterEach(cleanup)

  it.each([
    ['CRLF to LF', 'a\r\nb\r\n', 'x\ny\n', 'lf', /\r\n/],
    ['LF to CRLF', 'a\nb\n', 'x\r\ny\r\n', 'crlf', /(?<!\r)\n/],
  ] as const)('%s: store and model agree, and a keystroke keeps the new endings', (_n, before, after, eol, bad) => {
    const st = useEditorStore.getState()
    st.openBuffer(KEY, before, { language: 'plaintext' })
    render(<Harness />)
    const model = models.get(useEditorStore.getState().buffers[KEY].modelId) as FakeModel

    act(() => useEditorStore.getState().reloadBuffer(KEY, after))
    let buf = useEditorStore.getState().buffers[KEY]
    expect(buf.eol).toBe(eol)
    expect(buf.isDirty).toBe(false)
    expect(buf.content).toBe(after) // what a save would write
    expect(model.getValue()).toBe(after)

    act(() => model.type('z'))
    buf = useEditorStore.getState().buffers[KEY]
    expect(buf.content).toBe('z' + after)
    expect(buf.content).not.toMatch(bad)
    expect(buf.isDirty).toBe(true)
  })
})
