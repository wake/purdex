import { afterEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as string[])
vi.mock('monaco-editor', () => ({
  editor: {
    defineTheme: (id: string, d: { base: string }) => calls.push(`define:${id}:${d.base}`),
    setTheme: (id: string) => calls.push(`set:${id}`),
  },
}))
vi.mock('@monaco-editor/react', () => ({ loader: { config: () => {} } }))
vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/json/json.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/css/css.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/html/html.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/typescript/ts.worker?worker', () => ({ default: class {} }))

import { useThemeStore } from '../../stores/useThemeStore'
import './monaco-setup'

afterEach(() => useThemeStore.getState().setActiveTheme('dark'))

describe('monaco-setup theme sync', () => {
  it('defines then sets the current theme at setup', () => {
    expect(calls.slice(0, 2)).toEqual(['define:purdex-dark:vs-dark', 'set:purdex-dark'])
  })

  it('switching the active theme defines it, then sets it', () => {
    calls.length = 0
    useThemeStore.getState().setActiveTheme('light')
    expect(calls).toEqual(['define:purdex-light:vs', 'set:purdex-light'])
  })

  it('editing the active custom theme tokens defines and sets again', () => {
    const id = useThemeStore.getState().createCustomTheme('c', 'dark', {})
    useThemeStore.getState().setActiveTheme(id)
    calls.length = 0
    useThemeStore.getState().updateCustomTheme(id, { tokens: { ...useThemeStore.getState().customThemes[id].tokens, 'surface-primary': '#ffffff' } })
    expect(calls).toEqual([`define:purdex-${id}:vs`, `set:purdex-${id}`])
  })

  it('an unrelated store change does nothing', () => {
    calls.length = 0
    useThemeStore.getState().setActiveTheme('dark')
    calls.length = 0
    useThemeStore.getState().createCustomTheme('other', 'dark', {})
    expect(calls).toEqual([])
  })
})
