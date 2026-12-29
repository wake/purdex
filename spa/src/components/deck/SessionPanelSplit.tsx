// spa/src/components/deck/SessionPanelSplit.tsx — a session view (deck or chat) with the pane's right panel (U3 plan D10): the
// view on the left, the panel docked beside it or, in a narrow pane, laid over it (SessionSplit). The ONE place the two are put
// together, so the deck and the chat cannot grow two layouts. Whether the panel is open lives in `panel-memory`.
import { useCallback, useContext, useLayoutEffect, type ReactNode } from 'react'
import { closePanel, readPanel, rebindPanel, StaleFilesPanel, usePanel } from '../../lib/conversations/panel-memory'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'
import type { Capabilities } from '../../lib/conversations/types'
import { SessionRightPanel } from './SessionRightPanel'
import { SessionSplit } from './SessionSplit'

interface Props {
  paneKey: string
  /** The conversation the panel belongs to (`conversationBinding`). */
  binding: string
  turns: PanelTurn[]
  /** True only for the focused pane: Esc closes the focused pane's panel and no other. */
  active: boolean
  /** The pane is in front of its tab (focus or not): the changes panel asks only then. */
  visible: boolean
  /** The conversation's header status (the changes panel asks again when a turn stops running). */
  status: string
  /** REQUIRED. The conversation's live capabilities (the input's source): whether a message can be sent. */
  capabilities: Capabilities | undefined
  /** False while the view is not the one on show (the terminal layer under the deck): the panel is shut there, memory untouched. Default true. */
  shown?: boolean
  children: ReactNode
  /** Test hook: the container width instead of a measurement. */
  widthOverride?: number
}

export function SessionPanelSplit({ paneKey, binding, turns, active, visible, status, capabilities, shown = true, children, widthOverride }: Props) {
  const state = usePanel(paneKey, binding)
  const stale = useContext(StaleFilesPanel)
  // A panel left over from another conversation (/clear, relay, rebuild) is never shown; it is dropped (the files panel rebound) here, where it is seen
  // whether or not a panel is mounted (SessionSplit mounts it only while open).
  useLayoutEffect(() => {
    const raw = readPanel(paneKey)
    if (raw && raw.binding !== binding) rebindPanel(paneKey, binding)
  }, [paneKey, binding])
  const onClose = useCallback(() => closePanel(paneKey), [paneKey])
  return (
    <SessionSplit open={state !== undefined && shown && !stale} panelKind={state?.content.kind} onClose={onClose} escActive={active} widthOverride={widthOverride}
      panel={<SessionRightPanel paneKey={paneKey} binding={binding} turns={turns} active={active} visible={visible} status={status} capabilities={capabilities} />}>
      {children}
    </SessionSplit>
  )
}
