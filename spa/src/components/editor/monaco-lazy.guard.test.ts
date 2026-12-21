import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const MODULES = '(?:@monaco-editor/react|@monaco-editor/loader|monaco-editor)(?:/[^\'"]*)?'
const STATIC_IMPORT = new RegExp(`^\\s*import\\s+(?!type\\b)[^;'"]*?from\\s+['"]${MODULES}['"]|^\\s*import\\s+['"]${MODULES}['"]`, 'm')
// Type positions (`import('monaco-editor').editor.X`) are never awaited or chained with .then.
const DYNAMIC_IMPORT = new RegExp(`\\bawait\\s+import\\(\\s*['"]${MODULES}['"]|\\bimport\\(\\s*['"]${MODULES}['"]\\s*\\)\\s*\\.then`)

export function hasMonacoValueImport(source: string): boolean {
  return STATIC_IMPORT.test(source) || DYNAMIC_IMPORT.test(source)
}

const ALLOWED = new Set(['components/editor/monaco-lazy.tsx', 'components/editor/monaco-setup.ts'])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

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
    const srcRoot = join(__dirname, '..', '..')
    const offenders = walk(srcRoot)
      .map((f) => relative(srcRoot, f))
      .filter((f) => !ALLOWED.has(f))
      .filter((f) => hasMonacoValueImport(readFileSync(join(srcRoot, f), 'utf8')))
    expect(offenders).toEqual([])
  })
})
