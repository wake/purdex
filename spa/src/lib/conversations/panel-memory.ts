// spa/src/lib/conversations/panel-memory.ts — the pane's right panel state (U3 plan D10): whether it is open, what it shows,
// and how far it was scrolled. A tab-hosted view unmounts when the tab is switched away (CLAUDE.md), so this lives here,
// keyed by pane, and the panel reads it back on mount. Content is held by REFERENCE (turn / step ids), never a copy of the
// items: the conversation keeps changing under an open panel and the panel shows the current steps. Memory only.
import { createContext, useEffect, useSyncExternalStore } from 'react'
import { bindingMatchesLegacy, type SessionBinding } from '../rebuild/binding'
import { settleTreeMemory, treeBinding } from '../file-tree-memory'

export type PanelContent =
  /** One chain (run) of a turn: the chat work-row click. `firstStepId` names the run, `turnId` its turn. */
  | { kind: 'chain'; turnId: string; firstStepId: string }
  /** A step's whole output / diff (「顯示全部」). The step is looked up in `turnId` only: a step id alone is not unique. */
  | { kind: 'output'; turnId: string; stepId: string }
  /** A subagent step's own steps (same lookup rule). */
  | { kind: 'subagent'; turnId: string; stepId: string }
  /** The git change review (`components/git-review`); not a reference into the conversation. */
  | { kind: 'changes' }
  /** The session's file tree (`components/file-tree`); not a reference into the conversation. `tmuxInstance`: a restarted tmux gives the same code out again. */
  | ({ kind: 'files' } & SessionBinding)

/** The contents that point into the conversation's turns. */
export type StepPanelContent = Exclude<PanelContent, { kind: 'changes' | 'files' }>

export interface PanelState {
  /**
   * Which conversation the references belong to (the caller's `hostId` + session id, re-derived when the pane's session
   * changes: /clear, relay, rebuild). A state whose binding is not the live one is never shown and is dropped.
   */
  binding: string
  content: PanelContent
  /** Where the panel came from when it was opened from inside another panel view: ‹ goes back there. */
  back?: PanelContent
  scrollTop: number
}

/** The conversation a pane's memories (panel, scroll) belong to: host + session id, as the store keys it. */
export const conversationBinding = (hostId: string, sessionId: string | null | undefined): string => `${hostId}\0${sessionId ?? ''}`

/** The key of a pane's chat scroll memo (`lib/nex/transcript-scroll-memory`): per pane AND conversation. */
export const chatScrollKey = (paneKey: string, binding: string): string => `${paneKey}\0${binding}\0chat`

export const PANEL_MIN_PX = 320
export const PANEL_MAX_PX = 640
export const PANEL_FRACTION = 0.42
/** The changes view is a work surface (a side-by-side diff): wider, and with no upper limit. */
export const CHANGES_FRACTION = 0.6

export type PanelKind = PanelContent['kind']

/** The panel's width for a pane `containerPx` wide: 42 %, never under 320 nor over 640; the changes view 60 %, never under 320. */
export function panelWidth(containerPx: number, kind?: PanelKind): number {
  if (kind === 'changes') return Math.max(PANEL_MIN_PX, Math.round(containerPx * CHANGES_FRACTION))
  return Math.min(PANEL_MAX_PX, Math.max(PANEL_MIN_PX, Math.round(containerPx * PANEL_FRACTION)))
}
/** The same rule as CSS (the pane's width is the CSS's to know): a share of the flex row, clamped by min / max. */
export function panelWidthStyle(kind?: PanelKind): { width: string; minWidth: string; maxWidth?: string } {
  if (kind === 'changes') return { width: `${CHANGES_FRACTION * 100}%`, minWidth: `${PANEL_MIN_PX}px` }
  return { width: `${PANEL_FRACTION * 100}%`, minWidth: `${PANEL_MIN_PX}px`, maxWidth: `${PANEL_MAX_PX}px` }
}

const states = new Map<string, PanelState>()
const listeners = new Map<string, Set<() => void>>()

function emit(paneId: string): void {
  listeners.get(paneId)?.forEach((fn) => fn())
}

export function readPanel(paneId: string): PanelState | undefined {
  return states.get(paneId)
}

/** Opens (or replaces) the panel's content. Replacing from an open panel remembers where it came from. */
export function openPanel(paneId: string, binding: string, content: PanelContent, opts: { keepBack?: boolean } = {}): void {
  const prev = states.get(paneId)
  const back = opts.keepBack && prev && prev.binding === binding ? prev.content : undefined
  states.set(paneId, { binding, content, back, scrollTop: 0 })
  emit(paneId)
}

export function closePanel(paneId: string): void {
  if (states.delete(paneId)) emit(paneId)
}

/**
 * The pane's conversation changed (/clear, relay, rebuild). The file tree is opened by host + session code, not by the
 * conversation, so it stays (its `back` may point into the old conversation: cleared); everything else is closed.
 */
export function rebindPanel(paneId: string, binding: string): void {
  const prev = states.get(paneId)
  if (!prev || prev.binding === binding) return
  if (prev.content.kind !== 'files') return closePanel(paneId)
  states.set(paneId, { binding, content: prev.content, scrollTop: prev.scrollTop })
  emit(paneId)
}

/** ‹ in the header: back to the content the current one was opened from. */
export function panelBack(paneId: string): void {
  const prev = states.get(paneId)
  if (!prev?.back) return
  states.set(paneId, { binding: prev.binding, content: prev.back, scrollTop: 0 })
  emit(paneId)
}

/** Scrolling does not notify: nothing draws from it, the next mount reads it. */
export function setPanelScroll(paneId: string, scrollTop: number): void {
  const prev = states.get(paneId)
  if (prev) prev.scrollTop = scrollTop
}

export function forgetPanel(paneId: string): void {
  closePanel(paneId)
}

export function clearAllPanels(): void {
  const ids = [...states.keys()]
  states.clear()
  ids.forEach(emit)
}

function subscribe(paneId: string, fn: () => void): () => void {
  let set = listeners.get(paneId)
  if (!set) { set = new Set(); listeners.set(paneId, set) }
  set.add(fn)
  return () => {
    set.delete(fn)
    if (set.size === 0) listeners.delete(paneId)
  }
}

/** The pane's panel state, live. `openPanel` / `closePanel` replace the object, so identity comparison is enough. */
export function usePanel(paneId: string, binding: string): PanelState | undefined {
  return useSyncExternalStore((fn) => subscribe(paneId, fn), () => {
    const s = states.get(paneId)
    return s && s.binding === binding ? s : undefined
  })
}

/** Around a pane's views: the panel holds the file tree of another tmux session, and is about to be closed. */
export const StaleFilesPanel = createContext(false)

const isOtherTree = (c: PanelContent | undefined, now: SessionBinding): boolean =>
  c?.kind === 'files' && !bindingMatchesLegacy(c, now)

/** A tree opened before the pane knew its tmux generation takes the first one known: left empty it would match every later one. */
const withGeneration = <C extends PanelContent | undefined>(c: C, tmuxInstance: string): C =>
  c?.kind === 'files' && c.tmuxInstance === '' && tmuxInstance !== '' ? { ...c, tmuxInstance } : c

/**
 * The conversation can outlive its tmux session (a rebuild, a tmux restart): an open tree of the old one is closed, and a way back to it is
 * dropped. The pane runs it, under every view. Returns whether the panel shows such a tree now: no view may draw it (they read
 * `StaleFilesPanel`), because the close comes only after that render. What the tree remembers is settled here too: a closed
 * tree is not mounted to do it.
 */
export function useCloseStaleFilesPanel(paneKey: string, binding: string, hostId: string, sessionCode: string, tmuxInstance: string): boolean {
  const state = usePanel(paneKey, binding)
  useEffect(() => { settleTreeMemory(paneKey, treeBinding(hostId, sessionCode, tmuxInstance)) }, [paneKey, hostId, sessionCode, tmuxInstance])
  useEffect(() => {
    // The raw state: a panel still bound to the old conversation is rebound, and drawn, by the split right after this.
    const raw = readPanel(paneKey)
    if (!raw) return
    const now = { hostId, sessionCode, tmuxInstance }
    if (isOtherTree(raw.content, now)) return closePanel(paneKey)
    const content = withGeneration(raw.content, tmuxInstance)
    const back = isOtherTree(raw.back, now) ? undefined : withGeneration(raw.back, tmuxInstance)
    if (content === raw.content && back === raw.back) return
    states.set(paneKey, { ...raw, content, back })
    emit(paneKey)
  }, [state, paneKey, binding, hostId, sessionCode, tmuxInstance])
  return isOtherTree(state?.content, { hostId, sessionCode, tmuxInstance })
}
