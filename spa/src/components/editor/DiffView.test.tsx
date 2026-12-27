import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiffView } from './DiffView'
import { useThemeStore } from '../../stores/useThemeStore'

const spy = vi.hoisted(() => vi.fn())
vi.mock('./monaco-lazy', () => ({ DiffEditor: (p: Record<string, unknown>) => { spy(p); return <div data-testid="diff" /> } }))

afterEach(() => { cleanup(); spy.mockClear() })

const BASE = { readOnly: true, renderSideBySide: true, automaticLayout: true, fontSize: 13 }

describe('DiffView', () => {
  it('without the optional props the editor gets exactly what it always got', () => {
    render(<DiffView original="a" modified="b" language="go" />)
    const { originalModelPath, modifiedModelPath, ...rest } = spy.mock.calls[0][0]
    expect(rest).toEqual({ original: 'a', modified: 'b', language: 'go', theme: 'purdex-dark', options: BASE })
    expect(originalModelPath).not.toBe(modifiedModelPath)
  })

  it('follows the active Purdex theme', () => {
    render(<DiffView original="a" modified="b" language="go" />)
    act(() => useThemeStore.getState().setActiveTheme('light'))
    expect(spy.mock.calls.at(-1)![0].theme).toBe('purdex-light')
    act(() => useThemeStore.getState().setActiveTheme('dark'))
  })

  it('options are merged over the defaults, later ones win; onMount is passed through', () => {
    const onMount = vi.fn()
    render(<DiffView original="a" modified="b" language="go" onMount={onMount} options={{ fontSize: 11, minimap: { enabled: false } }} />)
    const p = spy.mock.calls[0][0]
    expect(p.options).toEqual({ ...BASE, fontSize: 11, minimap: { enabled: false } })
    expect(p.onMount).toBe(onMount)
  })

  it('react languages get .tsx/.jsx model paths, distinct per side and per instance', () => {
    render(<><DiffView original="a" modified="b" language="typescriptreact" /><DiffView original="a" modified="b" language="javascriptreact" /></>)
    const [a, b] = [spy.mock.calls[0][0], spy.mock.calls[1][0]]
    expect(a.originalModelPath).toMatch(/\.tsx$/)
    expect(a.modifiedModelPath).toMatch(/\.tsx$/)
    expect(b.originalModelPath).toMatch(/\.jsx$/)
    expect(a.originalModelPath).not.toBe(a.modifiedModelPath)
    expect(a.originalModelPath.replace(/\.tsx$/, '')).not.toBe(b.originalModelPath.replace(/\.jsx$/, ''))
  })

  it('keeps its model paths when the language changes (the wrapper reuses a model at a known path without syncing it)', () => {
    const { rerender } = render(<DiffView original="a" modified="b" language="typescriptreact" />)
    rerender(<DiffView original="a" modified="b" language="typescript" />)
    const [first, last] = [spy.mock.calls[0][0], spy.mock.calls.at(-1)![0]]
    expect(last.originalModelPath).toBe(first.originalModelPath)
    expect(last.modifiedModelPath).toBe(first.modifiedModelPath)
  })
})
