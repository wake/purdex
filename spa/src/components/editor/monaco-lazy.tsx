import { loadable } from './loadable'

// Monaco is ~MBs: load it (and its workers) on first use, never in the main chunk.
export const Editor = loadable(async () => {
  await import('./monaco-setup')
  const m = await import('@monaco-editor/react')
  return m.default
})

export const DiffEditor = loadable(async () => {
  await import('./monaco-setup')
  const m = await import('@monaco-editor/react')
  return m.DiffEditor
})
