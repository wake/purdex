import { useEffect, useRef } from 'react'
import { vi } from 'vitest'

type Eol = '\n' | '\r\n'

// A text model with the two EOL behaviours that matter here: `setValue` re-detects the EOL (like TextModel.setValue), while
// `executeEdits` (the full-range replace @monaco-editor/react does) converts the text to the EOL the model already has.
export class FakeModel {
  private text: string
  private eol: Eol
  private listeners = new Set<() => void>()
  readonly setValue = vi.fn((v: string) => {
    if (v.includes('\r\n')) this.eol = '\r\n'
    else if (v.includes('\n')) this.eol = '\n'
    this.text = v
    this.emit()
  })
  readonly executeEdits = vi.fn((v: string) => {
    this.text = v.replace(/\r\n|\r|\n/g, this.eol)
    this.emit()
  })

  constructor(text: string) {
    this.eol = text.includes('\r\n') ? '\r\n' : '\n'
    this.text = text
  }

  getValue = () => this.text
  getEOL = () => this.eol
  onDidChangeContent = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /** A keystroke: Monaco inserts the character, the model keeps its EOL. */
  type(ch: string) {
    this.text = ch + this.text
    this.emit()
  }

  private emit() {
    for (const fn of [...this.listeners]) fn()
  }
}

interface EditorProps { path?: string; value?: string; onChange?: (v: string | undefined) => void }

/** The wiring of @monaco-editor/react: subscribe to the model at mount, and a passive effect on `value` that replaces the whole text. */
export function useFakeMonacoEditor(props: EditorProps, models: Map<string, unknown>, create: boolean) {
  const propsRef = useRef(props)
  propsRef.current = props
  const modelRef = useRef<FakeModel | null>(null)
  const replacing = useRef(false)
  useEffect(() => {
    const path = propsRef.current.path ?? ''
    let m = models.get(path)
    if (!m && create) { m = new FakeModel(propsRef.current.value ?? ''); models.set(path, m) }
    if (!(m instanceof FakeModel)) return
    modelRef.current = m
    return m.onDidChangeContent(() => { if (!replacing.current) propsRef.current.onChange?.(m.getValue()) })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
  }, [])
  useEffect(() => {
    const m = modelRef.current
    if (!m || props.value === undefined || props.value === m.getValue()) return
    replacing.current = true
    m.executeEdits(props.value)
    replacing.current = false
  }, [props.value])
}
