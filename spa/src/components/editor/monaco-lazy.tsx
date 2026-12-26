import { loadable } from './loadable'
import { useI18nStore } from '../../stores/useI18nStore'

// Monaco reads its language pack while it evaluates, so the pack goes in first. Chosen at load: no hot switch.
async function loadMonacoSetup() {
  if (useI18nStore.getState().activeLocaleId === 'zh-TW') await import('monaco-editor/esm/nls.messages.zh-tw.js')
  await import('./monaco-setup')
}

// Monaco is ~MBs: load it (and its workers) on first use, never in the main chunk.
export const Editor = loadable(async () => {
  await loadMonacoSetup()
  const m = await import('@monaco-editor/react')
  return m.default
})

export const DiffEditor = loadable(async () => {
  await loadMonacoSetup()
  const m = await import('@monaco-editor/react')
  return m.DiffEditor
})
