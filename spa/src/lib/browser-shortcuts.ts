// spa/src/lib/browser-shortcuts.ts
import { registerTabShortcuts } from './tab-shortcut-registry'
import { canOpenBrowserPane } from './browser-pane-open'
import type { Pane } from '../types/tab'

const steers = (pane: Pane) => pane.content.kind === 'browser' && canOpenBrowserPane(pane.content.hostId)

registerTabShortcuts('browser', {
  'go-back': (_tab, pane) => { if (steers(pane)) window.electronAPI?.browserViewGoBack(pane.id) },
  'go-forward': (_tab, pane) => { if (steers(pane)) window.electronAPI?.browserViewGoForward(pane.id) },
  'reload': (_tab, pane) => { if (steers(pane)) window.electronAPI?.browserViewReload(pane.id) },
  'focus-url': (_tab, pane) => document.dispatchEvent(new CustomEvent('browser:focus-url', { detail: pane.id })),
  'print': (_tab, pane) => { if (steers(pane)) window.electronAPI?.browserViewPrint(pane.id) },
})
