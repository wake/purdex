import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiffView } from './DiffView'

const spy = vi.hoisted(() => vi.fn())
vi.mock('./monaco-lazy', () => ({ DiffEditor: (p: Record<string, unknown>) => { spy(p); return <div data-testid="diff" /> } }))

afterEach(() => { cleanup(); spy.mockClear() })

const BASE = { readOnly: true, renderSideBySide: true, automaticLayout: true, fontSize: 13 }

describe('DiffView', () => {
  it('without the optional props the editor gets exactly what it always got', () => {
    render(<DiffView original="a" modified="b" language="go" />)
    expect(spy.mock.calls[0][0]).toEqual({ original: 'a', modified: 'b', language: 'go', theme: 'vs-dark', options: BASE })
  })

  it('options are merged over the defaults, later ones win; onMount is passed through', () => {
    const onMount = vi.fn()
    render(<DiffView original="a" modified="b" language="go" onMount={onMount} options={{ fontSize: 11, minimap: { enabled: false } }} />)
    const p = spy.mock.calls[0][0]
    expect(p.options).toEqual({ ...BASE, fontSize: 11, minimap: { enabled: false } })
    expect(p.onMount).toBe(onMount)
  })
})
