import { lazy } from 'react'

// Monaco is ~MBs: load it (and its workers) on first use, never in the main chunk.
export const Editor = lazy(async () => {
  await import('./monaco-setup')
  const m = await import('@monaco-editor/react')
  return { default: m.default }
})

export const DiffEditor = lazy(async () => {
  await import('./monaco-setup')
  const m = await import('@monaco-editor/react')
  return { default: m.DiffEditor }
})
