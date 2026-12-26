import { describe, expect, it } from 'vitest'
import { registerBuiltinThemes } from './register-themes'
import { getTheme } from './theme-registry'
import { monacoThemeFor, monacoThemeId, toMonacoColor } from './monaco-theme'
import type { ThemeTokens } from './theme-tokens'

registerBuiltinThemes()
const tokensOf = (id: string) => getTheme(id)!.tokens

describe('toMonacoColor', () => {
  it('converts rgba and short hex, keeps full hex', () => {
    expect(toMonacoColor('rgba(189, 147, 249, 0.2)')).toBe('#bd93f933')
    expect(toMonacoColor('#abc')).toBe('#aabbcc')
    expect(toMonacoColor('#AABBCC')).toBe('#aabbcc')
    expect(toMonacoColor('#bf616a33')).toBe('#bf616a33')
    expect(toMonacoColor('rgb(1, 2, 3)')).toBe('#010203')
  })
  it('returns undefined for what it cannot convert', () => {
    expect(toMonacoColor('red')).toBeUndefined()
    expect(toMonacoColor('var(--x)')).toBeUndefined()
    expect(toMonacoColor('')).toBeUndefined()
  })
})

describe('monacoThemeFor', () => {
  it('id follows the theme; base follows surface-primary luminance', () => {
    expect(monacoThemeId('nord')).toBe('purdex-nord')
    expect(monacoThemeFor('light', tokensOf('light')).data.base).toBe('vs')
    for (const id of ['dark', 'nord', 'dracula']) expect(monacoThemeFor(id, tokensOf(id)).data.base).toBe('vs-dark')
    expect(monacoThemeFor('c', { ...tokensOf('dark'), 'surface-primary': '#ffffff' }).data.base).toBe('vs')
    // either side of the 0.5 relative luminance line: #c0c0c0 is 0.527, #b0b0b0 is 0.434
    expect(monacoThemeFor('c', { ...tokensOf('dark'), 'surface-primary': '#c0c0c0' }).data.base).toBe('vs')
    expect(monacoThemeFor('c', { ...tokensOf('dark'), 'surface-primary': '#b0b0b0' }).data.base).toBe('vs-dark')
  })
  it('maps tokens to colors; line highlight has no border', () => {
    const c = monacoThemeFor('dracula', tokensOf('dracula')).data.colors
    expect(c['editor.background']).toBe('#282a36')
    expect(c['editorCursor.foreground']).toBe(tokensOf('dracula').accent)
    expect(c['editor.selectionBackground']).toBe('#bd93f933')
    expect(c['editor.lineHighlightBorder']).toBe('#00000000')
  })
  it('every builtin theme gives both diff colors an alpha', () => {
    for (const id of ['dark', 'light', 'nord', 'dracula']) {
      const c = monacoThemeFor(id, tokensOf(id)).data.colors
      expect(c['diffEditor.insertedTextBackground']).toMatch(/^#[0-9a-f]{6}[0-9a-f]{2}$/)
      expect(c['diffEditor.removedTextBackground']).toMatch(/^#[0-9a-f]{6}[0-9a-f]{2}$/)
    }
  })
  it('skips colors it cannot convert without throwing', () => {
    const t = { ...tokensOf('dark'), accent: 'not-a-color' } as ThemeTokens
    const c = monacoThemeFor('x', t).data.colors
    expect(c).not.toHaveProperty('editorCursor.foreground')
    expect(c['editor.background']).toBeDefined()
  })
})
