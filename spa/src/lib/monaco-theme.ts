// Pure helpers only: no monaco import (the editor chunk must stay lazy).
import type { ThemeTokens } from './theme-tokens'

export interface MonacoThemeData {
  base: 'vs' | 'vs-dark'
  inherit: true
  rules: []
  colors: Record<string, string>
}

export const monacoThemeId = (themeId: string) => `purdex-${themeId}`

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')

/** A token (`#rgb`, `#rrggbb[aa]`, `rgb()`/`rgba()`) as Monaco's `#rrggbb[aa]`; undefined when it is none of those. */
export function toMonacoColor(value: string): string | undefined {
  const v = value.trim().toLowerCase()
  if (/^#[0-9a-f]{3}$/.test(v)) return '#' + [...v.slice(1)].map((c) => c + c).join('')
  if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/.test(v)) return v
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v)
  if (!m) return undefined
  return '#' + hex2(+m[1]) + hex2(+m[2]) + hex2(+m[3]) + (m[4] === undefined ? '' : hex2(parseFloat(m[4]) * 255))
}

function isLight(color: string | undefined): boolean {
  if (!color) return false
  const lin = (i: number) => { const c = parseInt(color.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5) > 0.5
}

// Monaco rejects opaque diff backgrounds, so those two get 33 when the token has no alpha.
const withAlpha = (c: string | undefined) => (c && c.length === 7 ? c + '33' : c)

export function monacoThemeFor(themeId: string, tokens: ThemeTokens): { id: string; data: MonacoThemeData } {
  const c = (k: keyof ThemeTokens) => toMonacoColor(tokens[k])
  const candidates: Record<string, string | undefined> = {
    'editor.background': c('surface-primary'),
    'editor.foreground': c('text-primary'),
    'editor.lineHighlightBackground': c('surface-hover'),
    // Monaco draws a 2px border whenever the theme defines this color, even when it matches the background.
    'editor.lineHighlightBorder': '#00000000',
    'editor.selectionBackground': c('accent-muted'),
    'editorCursor.foreground': c('accent'),
    'editorLineNumber.foreground': c('text-muted'),
    'editorLineNumber.activeForeground': c('text-secondary'),
    'editorWidget.background': c('surface-elevated'),
    'editorWidget.border': c('border-default'),
    'diffEditor.insertedTextBackground': withAlpha(c('status-success')),
    'diffEditor.removedTextBackground': withAlpha(c('status-error')),
  }
  const colors = Object.fromEntries(Object.entries(candidates).filter((e): e is [string, string] => !!e[1]))
  return {
    id: monacoThemeId(themeId),
    data: { base: isLight(candidates['editor.background']) ? 'vs' : 'vs-dark', inherit: true, rules: [], colors },
  }
}
