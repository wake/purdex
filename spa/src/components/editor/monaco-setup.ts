import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import { useThemeStore } from '../../stores/useThemeStore'
import { getTheme } from '../../lib/theme-registry'
import { monacoThemeFor } from '../../lib/monaco-theme'

// Bundle Monaco instead of letting the loader fetch it from a CDN.
const workers: Record<string, new () => Worker> = {
  json: JsonWorker,
  css: CssWorker,
  scss: CssWorker,
  less: CssWorker,
  html: HtmlWorker,
  handlebars: HtmlWorker,
  razor: HtmlWorker,
  typescript: TsWorker,
  javascript: TsWorker,
}

self.MonacoEnvironment = {
  getWorker: (_id, label) => new (workers[label] ?? EditorWorker)(),
}

loader.config({ monaco })

// Not `useMonaco()`: that calls `loader.init()` itself and could start Monaco before the language pack is in.
// Keeps Monaco's (global) theme on the active Purdex theme. zustand notifies synchronously, so the theme exists
// before React hands the new id to the editors.
export function syncMonacoTheme(m: typeof monaco): void {
  const apply = () => {
    const { activeThemeId } = useThemeStore.getState()
    const def = getTheme(activeThemeId)
    if (!def) return
    const { id, data } = monacoThemeFor(activeThemeId, def.tokens)
    m.editor.defineTheme(id, data)
    m.editor.setTheme(id)
  }
  apply()
  useThemeStore.subscribe((s, prev) => {
    if (s.activeThemeId !== prev.activeThemeId || s.customThemes[s.activeThemeId] !== prev.customThemes[s.activeThemeId]) apply()
  })
}

syncMonacoTheme(monaco)
