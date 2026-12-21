import { describe, it, expect } from 'vitest'

const MODULES = '(?:@monaco-editor/react|@monaco-editor/loader|monaco-editor)(?:/[^\'"]*)?'
const STATIC_IMPORT = new RegExp(`^\\s*import\\s+(?!type\\b)[^;'"]*?from\\s+['"]${MODULES}['"]|^\\s*import\\s+['"]${MODULES}['"]`, 'm')
// Type positions (`import('monaco-editor').editor.X`) are never awaited or chained with .then.
const DYNAMIC_IMPORT = new RegExp(`\\bawait\\s+import\\(\\s*['"]${MODULES}['"]|\\bimport\\(\\s*['"]${MODULES}['"]\\s*\\)\\s*\\.then`)

export function hasMonacoValueImport(source: string): boolean {
  return STATIC_IMPORT.test(source) || DYNAMIC_IMPORT.test(source)
}

const ALLOWED = new Set(['/src/components/editor/monaco-lazy.tsx', '/src/components/editor/monaco-setup.ts'])
const sources = import.meta.glob<string>('/src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true })

describe('hasMonacoValueImport', () => {
  it('lets type imports through', () => {
    expect(hasMonacoValueImport(`import type { DiffOnMount } from '@monaco-editor/react'`)).toBe(false)
    expect(hasMonacoValueImport(`import type { editor } from 'monaco-editor'`)).toBe(false)
    expect(hasMonacoValueImport(`const x: import('monaco-editor').editor.IStandaloneCodeEditor | null = null`)).toBe(false)
  })
  it('blocks static and dynamic value imports', () => {
    expect(hasMonacoValueImport(`import Editor, { type OnMount } from '@monaco-editor/react'`)).toBe(true)
    expect(hasMonacoValueImport(`import { DiffEditor } from '@monaco-editor/react'`)).toBe(true)
    expect(hasMonacoValueImport(`import * as monaco from 'monaco-editor'`)).toBe(true)
    expect(hasMonacoValueImport(`import W from 'monaco-editor/esm/vs/editor/editor.worker?worker'`)).toBe(true)
    expect(hasMonacoValueImport(`const m = await import('@monaco-editor/react')`)).toBe(true)
    expect(hasMonacoValueImport(`import('monaco-editor').then((m) => m)`)).toBe(true)
  })
})

describe('monaco value imports stay behind monaco-lazy', () => {
  it('only monaco-lazy.tsx and monaco-setup.ts import monaco as a value', () => {
    const offenders = Object.entries(sources)
      .filter(([f]) => !ALLOWED.has(f) && !/\.(test|spec)\.(ts|tsx)$/.test(f))
      .filter(([, src]) => hasMonacoValueImport(src))
      .map(([f]) => f)
    expect(offenders).toEqual([])
  })
})
