import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiffView } from './DiffView'
import { useThemeStore } from '../../stores/useThemeStore'

const spy = vi.hoisted(() => vi.fn())
const order = vi.hoisted(() => [] as string[])
// The fake DiffEditor records its own dispose on unmount, like the real wrapper.
vi.mock('./monaco-lazy', async () => {
  const { useEffect } = await import('react')
  return { DiffEditor: (p: Record<string, unknown>) => { spy(p); useEffect(() => () => { order.push('wrapper-dispose') }, []); return <div data-testid="diff" /> } }
})

afterEach(() => { cleanup(); spy.mockClear(); order.length = 0 })

const BASE = { readOnly: true, renderSideBySide: true, automaticLayout: true, fontSize: 13 }

describe('DiffView', () => {
  it('without the optional props the editor gets exactly what it always got', () => {
    render(<DiffView original="a" modified="b" language="go" />)
    const { originalModelPath, modifiedModelPath, onMount, ...rest } = spy.mock.calls[0][0]
    expect(typeof onMount).toBe('function')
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
    expect(typeof p.onMount).toBe('function')
    const ed = { getModel: () => null, setModel: vi.fn() }
    p.onMount(ed, {})
    expect(onMount).toHaveBeenCalledWith(ed, {})
  })

  it('on unmount detaches the models before the wrapper disposes, then disposes each once', () => {
    const models = { original: { dispose: vi.fn(() => order.push('dispose-o')) }, modified: { dispose: vi.fn(() => order.push('dispose-m')) } }
    const ed = { getModel: () => models, setModel: vi.fn((m: unknown) => order.push(`setModel-${m}`)) }
    const onMount = vi.fn()
    const { unmount } = render(<DiffView original="a" modified="b" language="go" onMount={onMount} />)
    spy.mock.calls[0][0].onMount(ed, {})
    unmount()
    expect(order[0]).toBe('setModel-null')
    expect(order.indexOf('setModel-null')).toBeLessThan(order.indexOf('wrapper-dispose'))
    expect(models.original.dispose).toHaveBeenCalledTimes(1)
    expect(models.modified.dispose).toHaveBeenCalledTimes(1)
    expect(onMount).toHaveBeenCalledTimes(1)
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
