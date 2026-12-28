import { registerTabShortcuts } from '../tab-shortcut-registry'
import { resolveWorkspaceId } from '../resolve-pane-workspace'
import { useQuickOpenStore } from './quick-open-store'
import { useSessionStore } from '../../stores/useSessionStore'
import type { Session } from '../host-api'

/** The session whose cwd is the nearest ancestor of `filePath` (longest wins); never the control-mode one (its cwd is the home directory). */
export function sessionForFile(sessions: Session[] | undefined, filePath: string): Session | undefined {
  let best: Session | undefined
  for (const s of sessions ?? []) {
    if (s.control) continue
    const cwd = s.cwd.replace(/\/+$/, '')
    if (cwd && filePath.startsWith(`${cwd}/`) && (!best || cwd.length > best.cwd.replace(/\/+$/, '').length)) best = s
  }
  return best
}

const openFor = (hostId: string, sessionCode: string, paneId: string) => {
  const sourceWorkspaceId = resolveWorkspaceId(paneId)
  if (sourceWorkspaceId && sessionCode) useQuickOpenStore.getState().open({ hostId, sessionCode, sourceWorkspaceId, mode: 'files' })
}

// ⌘P arrives as the menu's `print` action; browser tabs keep it as print.
registerTabShortcuts('tmux-session', {
  print: (_tab, pane) => {
    if (pane.content.kind === 'tmux-session') openFor(pane.content.hostId, pane.content.sessionCode, pane.id)
  },
})
registerTabShortcuts('editor', {
  print: (_tab, pane) => {
    const c = pane.content
    if (c.kind !== 'editor' || c.source.type !== 'daemon') return
    const s = sessionForFile(useSessionStore.getState().sessions[c.source.hostId], c.filePath)
    if (s) openFor(c.source.hostId, s.code, pane.id)
  },
})
