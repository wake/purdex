import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import type { editor } from 'monaco-editor'
import { MonacoWrapper } from './MonacoWrapper'
import { FakeModel } from './__tests__/fake-monaco-model'
import { useThemeStore } from '../../stores/useThemeStore'
import {
  DEFAULT_EDITOR_SETTINGS,
  useEditorSettingsStore,
} from '../../stores/useEditorSettingsStore'

const editorPropsSpy = vi.hoisted(() => vi.fn())
const editorMock = vi.hoisted(() => ({
  addAction: vi.fn(),
  onDidChangeCursorPosition: vi.fn(),
  restoreViewState: vi.fn(),
  saveViewState: vi.fn(() => ({ scrollTop: 42 })),
  focus: vi.fn(),
  setPosition: vi.fn(),
  revealLineInCenter: vi.fn(),
}))

// Like the real @monaco-editor/react, the mock calls `onMount` ONCE per editor instance, from an effect. With
// `mountControl.defer` set it holds the call in `pending` instead, so a test can model Monaco's asynchronous load:
// the wrapper's own effects (activation focus included) run while the editor does not exist yet.
const mountControl = vi.hoisted(() => ({ defer: false, pending: null as null | (() => void) }))

// Models Monaco already holds, by URI path: the real wrapper reuses one found at `path` as is.
const models = vi.hoisted(() => new Map<string, unknown>())
// Off by default: with it on, the mock creates a FakeModel at the path (like the real wrapper) and wires onChange / the value effect.
const modelControl = vi.hoisted(() => ({ create: false }))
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
      editorPropsSpy(props)
      useFakeMonacoEditor(props, models, modelControl.create)
      const onMount = props.onMount as ((editor: typeof editorMock, monaco: typeof fakeMonaco) => void) | undefined
      useEffect(() => {
        ;(props.beforeMount as ((monaco: typeof fakeMonaco) => void) | undefined)?.(fakeMonaco)
        const fire = () => onMount?.(editorMock, fakeMonaco)
        if (mountControl.defer) mountControl.pending = fire
        else fire()
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance, like the real editor
      }, [])
      return <div data-testid="monaco-editor" />
    },
  }
})

function renderMonaco(isActive: boolean, isFocusTarget: boolean) {
  return render(
    <MonacoWrapper content="hello" language="markdown" modelId="model-1" isActive={isActive} isFocusTarget={isFocusTarget}
      initialViewState={null} onChange={() => {}} onCursorChange={() => {}}
      onViewStateChange={() => {}} onSave={() => {}} />,
  )
}

function rerenderMonaco(rerender: (ui: ReactElement) => void, isActive: boolean, isFocusTarget: boolean) {
  rerender(
    <MonacoWrapper content="hello" language="markdown" modelId="model-1" isActive={isActive} isFocusTarget={isFocusTarget}
      initialViewState={null} onChange={() => {}} onCursorChange={() => {}}
      onViewStateChange={() => {}} onSave={() => {}} />,
  )
}

describe('MonacoWrapper', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mountControl.defer = false
    mountControl.pending = null
    modelControl.create = false
    models.clear()
    // merge-mode reset so zustand actions stay on the store.
    useEditorSettingsStore.setState({ ...DEFAULT_EDITOR_SETTINGS })
  })

  afterEach(() => {
    cleanup()
    useEditorSettingsStore.setState({ ...DEFAULT_EDITOR_SETTINGS })
  })

  it('hands Monaco typescript for typescriptreact', () => {
    render(
      <MonacoWrapper content="x" language="typescriptreact" modelId="m" isActive={true} initialViewState={null}
        onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />,
    )
    expect(editorPropsSpy.mock.calls.at(-1)?.[0].language).toBe('typescript')
  })

  it('follows the active Purdex theme', () => {
    renderMonaco(true, false)
    expect(editorPropsSpy.mock.calls.at(-1)?.[0].theme).toBe('purdex-dark')
    act(() => useThemeStore.getState().setActiveTheme('nord'))
    expect(editorPropsSpy.mock.calls.at(-1)?.[0].theme).toBe('purdex-nord')
    act(() => useThemeStore.getState().setActiveTheme('dark'))
  })

  it('uses the provided modelId as Monaco path', () => {
    render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={() => {}}
        onSave={() => {}}
      />,
    )

    expect(editorPropsSpy).toHaveBeenCalledWith(expect.objectContaining({ path: 'model-1' }))
  })

  it('restores and saves pane view state', () => {
    const onViewStateChange = vi.fn()
    const initialViewState = { scrollTop: 12 } as unknown as editor.ICodeEditorViewState
    const { unmount } = render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={initialViewState}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={onViewStateChange}
        onSave={() => {}}
      />,
    )

    expect(editorMock.restoreViewState).toHaveBeenCalledWith(initialViewState)

    unmount()

    expect(onViewStateChange).toHaveBeenCalledWith({ scrollTop: 42 })
  })

  it('does not save view state during a normal rerender', () => {
    const firstOnViewStateChange = vi.fn()
    const secondOnViewStateChange = vi.fn()
    const { rerender, unmount } = render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={firstOnViewStateChange}
        onSave={() => {}}
      />,
    )

    rerender(
      <MonacoWrapper
        content="hello world"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={secondOnViewStateChange}
        onSave={() => {}}
      />,
    )

    expect(firstOnViewStateChange).not.toHaveBeenCalled()
    expect(secondOnViewStateChange).not.toHaveBeenCalled()

    unmount()

    expect(firstOnViewStateChange).not.toHaveBeenCalled()
    expect(secondOnViewStateChange).toHaveBeenCalledWith({ scrollTop: 42 })
  })

  it('uses the latest onSave callback for Monaco save action', () => {
    const firstOnSave = vi.fn()
    const secondOnSave = vi.fn()
    const { rerender } = render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={() => {}}
        onSave={firstOnSave}
      />,
    )

    rerender(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={() => {}}
        onSave={secondOnSave}
      />,
    )

    const action = editorMock.addAction.mock.calls[0]?.[0] as { run: () => void }
    action.run()

    expect(firstOnSave).not.toHaveBeenCalled()
    expect(secondOnSave).toHaveBeenCalledTimes(1)
  })

  // Shell cleanup §8.2: programmatic focus only at activation (mount active, or isActive false→true), and only
  // when this pane is its tab's focus target. `isActive` alone keeps driving everything that is not focus.
  describe('activation-only focus', () => {
    it('focuses at mount when active and the focus target', () => {
      renderMonaco(true, true)
      expect(editorMock.focus).toHaveBeenCalled()
    })

    it('does not focus at mount when active but not the focus target', () => {
      renderMonaco(true, false)
      expect(editorMock.focus).not.toHaveBeenCalled()
    })

    it('does not focus at mount when the target but inactive', () => {
      renderMonaco(false, true)
      expect(editorMock.focus).not.toHaveBeenCalled()
    })

    it('focuses on inactive→active when the focus target', () => {
      const { rerender } = renderMonaco(false, true)
      editorMock.focus.mockClear()
      rerenderMonaco(rerender, true, true)
      expect(editorMock.focus).toHaveBeenCalledTimes(1)
    })

    it('does not focus on inactive→active when not the focus target', () => {
      const { rerender } = renderMonaco(false, false)
      rerenderMonaco(rerender, true, false)
      expect(editorMock.focus).not.toHaveBeenCalled()
    })

    it('does not focus when it becomes the focus target while already active (a click in a visible tab)', () => {
      const { rerender } = renderMonaco(true, false)
      rerenderMonaco(rerender, true, true)
      expect(editorMock.focus).not.toHaveBeenCalled()
    })

    describe('editor mounts after activation (async Monaco load)', () => {
      beforeEach(() => {
        mountControl.defer = true
      })

      it('focuses on the late mount when active and the focus target', () => {
        renderMonaco(true, true)
        expect(editorMock.focus).not.toHaveBeenCalled() // no editor yet: the activation path had nothing to focus
        act(() => mountControl.pending?.())
        expect(editorMock.focus).toHaveBeenCalledTimes(1)
      })

      it('does not focus on the late mount when active but not the focus target', () => {
        renderMonaco(true, false)
        act(() => mountControl.pending?.())
        expect(editorMock.focus).not.toHaveBeenCalled()
      })

      it('reads the focus target at mount time: no focus if another pane became the target meanwhile', () => {
        const { rerender } = renderMonaco(true, true)
        rerenderMonaco(rerender, true, false)
        act(() => mountControl.pending?.())
        expect(editorMock.focus).not.toHaveBeenCalled()
      })

      it('does not focus on the late mount when inactive', () => {
        renderMonaco(false, true)
        act(() => mountControl.pending?.())
        expect(editorMock.focus).not.toHaveBeenCalled()
      })
    })
  })

  it('M1-1: Editor options reflect useEditorSettingsStore values', () => {
    useEditorSettingsStore.setState({
      tabSize: 4,
      insertSpaces: false,
      wordWrap: 'off',
      lineNumbers: 'off',
      minimap: false,
      fontSize: 20,
    })

    render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={() => {}}
        onSave={() => {}}
      />,
    )

    const lastCall = editorPropsSpy.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> }
    expect(lastCall.options).toEqual(
      expect.objectContaining({
        tabSize: 4,
        insertSpaces: false,
        wordWrap: 'off',
        lineNumbers: 'off',
        minimap: { enabled: false },
        fontSize: 20,
      }),
    )
  })

  it('passes readOnly into the Monaco options, off by default', () => {
    const props = { content: 'x', language: 'plaintext', modelId: 'm', isActive: true, initialViewState: null, onChange: () => {}, onCursorChange: () => {}, onViewStateChange: () => {}, onSave: () => {} }
    const { rerender } = render(<MonacoWrapper {...props} />)
    expect((editorPropsSpy.mock.calls.at(-1)?.[0] as { options: { readOnly: boolean } }).options.readOnly).toBe(false)
    rerender(<MonacoWrapper {...props} readOnly />)
    expect((editorPropsSpy.mock.calls.at(-1)?.[0] as { options: { readOnly: boolean } }).options.readOnly).toBe(true)
  })

  it('enables scrollBeyondLastLine so the bottom has a scroll buffer', () => {
    render(
      <MonacoWrapper
        content="hello"
        language="markdown"
        modelId="model-1"
        isActive={true}
        initialViewState={null}
        onChange={() => {}}
        onCursorChange={() => {}}
        onViewStateChange={() => {}}
        onSave={() => {}}
      />,
    )

    const lastCall = editorPropsSpy.mock.calls.at(-1)?.[0] as { options: Record<string, unknown> }
    expect(lastCall.options).toEqual(
      expect.objectContaining({ scrollBeyondLastLine: true }),
    )
  })

  describe('reveal', () => {
    const base = { content: 'hello', language: 'typescript', modelId: 'model-1', isActive: true, onChange: () => {}, onCursorChange: () => {}, onViewStateChange: () => {}, onSave: () => {} }

    it('scrolls after restoring the view state when mounted with a reveal, then reports it', () => {
      const onRevealed = vi.fn()
      render(<MonacoWrapper {...base} initialViewState={{ scrollTop: 9 } as unknown as editor.ICodeEditorViewState} reveal={{ line: 40, column: 3 }} onRevealed={onRevealed} />)
      expect(editorMock.setPosition).toHaveBeenCalledWith({ lineNumber: 40, column: 3 })
      expect(editorMock.revealLineInCenter).toHaveBeenCalledWith(40)
      expect(editorMock.restoreViewState.mock.invocationCallOrder[0]).toBeLessThan(editorMock.revealLineInCenter.mock.invocationCallOrder[0])
      expect(onRevealed).toHaveBeenCalledTimes(1)
    })

    it('scrolls when the reveal arrives after the editor is mounted', () => {
      const onRevealed = vi.fn()
      const { rerender } = render(<MonacoWrapper {...base} initialViewState={null} onRevealed={onRevealed} />)
      expect(editorMock.revealLineInCenter).not.toHaveBeenCalled()
      rerender(<MonacoWrapper {...base} initialViewState={null} reveal={{ line: 7, column: 1 }} onRevealed={onRevealed} />)
      expect(editorMock.revealLineInCenter).toHaveBeenCalledWith(7)
      expect(onRevealed).toHaveBeenCalledTimes(1)
    })

    it('waits for the editor when Monaco has not loaded yet', () => {
      mountControl.defer = true
      const onRevealed = vi.fn()
      render(<MonacoWrapper {...base} initialViewState={null} reveal={{ line: 5, column: 1 }} onRevealed={onRevealed} />)
      expect(onRevealed).not.toHaveBeenCalled()
      act(() => { mountControl.pending?.() })
      expect(editorMock.revealLineInCenter).toHaveBeenCalledWith(5)
      expect(onRevealed).toHaveBeenCalledTimes(1)
    })
  })

  it('gives react languages a .tsx/.jsx model path and leaves others bare', () => {
    const r = (language: string, modelId: string) => {
      editorPropsSpy.mockClear()
      render(<MonacoWrapper content="x" language={language} modelId={modelId} isActive={true}
        initialViewState={null} onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />)
      return editorPropsSpy.mock.calls[0][0].path
    }
    expect(r('typescriptreact', 'm-tsx')).toBe('m-tsx.tsx')
    expect(r('javascriptreact', 'm-jsx')).toBe('m-jsx.jsx')
    expect(r('typescript', 'm-ts')).toBe('m-ts')
  })

  // The wrapper reuses a model it finds at `path` without syncing `value`: a path that changed back, or a remount, would show stale text.
  it('brings a model already held at the path up to the content, on mount and when the language moves the path', () => {
    const model = (v: string) => { const m = { v, getValue: () => m.v, setValue: vi.fn((x: string) => { m.v = x }) }; return m }
    const tsx = model('old tsx'), ts = model('old ts'), same = model('now')
    models.set('m-sync.tsx', tsx); models.set('m-sync', ts); models.set('m-same', same)
    const el = (language: string, content: string) => (
      <MonacoWrapper content={content} language={language} modelId="m-sync" isActive={true}
        initialViewState={null} onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />
    )
    const { rerender } = render(el('typescriptreact', 'now'))
    expect(tsx.setValue).toHaveBeenCalledWith('now')
    rerender(el('typescript', 'later'))
    expect(ts.setValue).toHaveBeenCalledWith('later')
    expect(editorPropsSpy.mock.calls.at(-1)![0].path).toBe('m-sync')
    render(<MonacoWrapper content="now" language="go" modelId="m-same" isActive={true}
      initialViewState={null} onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />)
    expect(same.setValue).not.toHaveBeenCalled() // already current: undo history is kept
    models.clear()
  })

  it('gives Monaco the content in one EOL only for a mixed-eol buffer (else value would never equal the model)', () => {
    const el = (mixedEol?: 'crlf' | 'lf' | null) => (
      <MonacoWrapper content={'a\r\nb\nc\r'} language="plaintext" modelId="m-eol" isActive={true} mixedEol={mixedEol}
        initialViewState={null} onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />
    )
    const { rerender } = render(el('lf'))
    expect(editorPropsSpy.mock.calls.at(-1)![0].value).toBe('a\nb\nc\n')
    rerender(el('crlf'))
    expect(editorPropsSpy.mock.calls.at(-1)![0].value).toBe('a\r\nb\r\nc\r\n')
    rerender(el(undefined))
    expect(editorPropsSpy.mock.calls.at(-1)![0].value).toBe('a\r\nb\nc\r')
    rerender(el(null))
    expect(editorPropsSpy.mock.calls.at(-1)![0].value).toBe('a\r\nb\nc\r')
  })

  it('a remount reads the EOL of the model Monaco kept from its very first render', () => {
    const el = (modelId: string) => (
      <MonacoWrapper content={'a\r\nb\n'} language="plaintext" modelId={modelId} isActive={true} mixedEol="lf"
        initialViewState={null} onChange={() => {}} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />
    )
    render(el('m-first')).unmount() // Monaco is loaded from here on
    const kept = { v: 'a\r\nb\r\n', getValue: () => kept.v, setValue: vi.fn((x: string) => { kept.v = x }), getEOL: () => '\r\n' }
    models.set('m-kept', kept)
    editorPropsSpy.mockClear()
    render(el('m-kept'))
    expect(editorPropsSpy.mock.calls[0]![0].value).toBe('a\r\nb\r\n')
    expect(kept.setValue).not.toHaveBeenCalled()
    models.clear()
  })

  // @monaco-editor/react replaces the text with executeEdits, which keeps the model's EOL; only setValue re-detects it.
  describe('a content whose line endings differ from the model', () => {
    const el = (content: string, onChange: (v: string) => void, mixedEol: 'crlf' | 'lf' | null = null) => (
      <MonacoWrapper content={content} language="plaintext" modelId="m-reol" isActive={true} mixedEol={mixedEol}
        initialViewState={null} onChange={onChange} onCursorChange={() => {}} onViewStateChange={() => {}} onSave={() => {}} />
    )
    const open = (content: string, onChange = vi.fn()) => {
      modelControl.create = true
      const r = render(el(content, onChange))
      return { ...r, model: models.get('m-reol') as FakeModel, onChange }
    }

    it.each([
      ['CRLF to LF', 'a\r\nb\r\n', 'x\ny\n', '\n'],
      ['LF to CRLF', 'a\nb\n', 'x\r\ny\r\n', '\r\n'],
    ])('%s: setValue brings the model along, once, and the value effect has nothing left to replace', (_n, from, to, eol) => {
      const { model, rerender, onChange } = open(from)
      rerender(el(to, onChange))
      expect(model.getEOL()).toBe(eol)
      expect(model.getValue()).toBe(to)
      expect(model.setValue).toHaveBeenCalledTimes(1)
      expect(model.executeEdits).not.toHaveBeenCalled()
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith(to)
    })

    it('leaves the model alone (undo kept) when the EOL is the same', () => {
      const { model, rerender, onChange } = open('a\r\nb\r\n')
      rerender(el('c\r\nd\r\n', onChange))
      expect(model.setValue).not.toHaveBeenCalled()
      expect(model.getValue()).toBe('c\r\nd\r\n')
    })

    it('leaves a mixed-eol buffer to the modelValue path', () => {
      modelControl.create = true
      const onChange = vi.fn()
      const { rerender } = render(el('a\r\nb\nc\n', onChange, 'lf'))
      const model = models.get('m-reol') as FakeModel
      rerender(el('a\r\nb\nd\n', onChange, 'lf')) // disk form holds a CRLF, the model is LF
      expect(model.setValue).not.toHaveBeenCalled()
    })

    it('does nothing for a content with no line break', () => {
      const { model, rerender, onChange } = open('a\r\nb\r\n')
      rerender(el('abc', onChange))
      expect(model.setValue).not.toHaveBeenCalled()
    })
  })
})
