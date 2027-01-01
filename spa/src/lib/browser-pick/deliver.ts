// A picked element on its way to a conversation's input (spec §5.3, §5.4). Nothing is sent: the user reads it there first.
import { useTabStore } from '../../stores/useTabStore'
import { useUndoToast } from '../../stores/useUndoToast'
import { insertIntoPane } from '../conversations/pane-composer'
import { copyText } from '../copy-text'
import { hostLabel, hostLookOf } from '../host-look'
import { isLoopbackUrl } from '../loopback-url'
import { activateTabPane } from '../open-session-tab'
import type { TFunction } from '../pane-labels'
import { findPane } from '../pane-tree'
import { elementMessage, type Picked } from './element-message'
import { conversationAt, pickTargets } from './targets'

const THIS_MAC = '執行 App 的這台 Mac'

function isStillThere(paneId: string, hostId: string | undefined): boolean {
  return Object.values(useTabStore.getState().tabs).some((tab) => {
    const content = findPane(tab.layout, paneId)?.content
    return content?.kind === 'browser' && content.hostId === hostId
  })
}

/** The text did not go in: say so, and offer it. The clipboard is written only when asked. */
function sayLost(text: string, t: TFunction): void {
  const copy = () => { copyText(text).catch(() => sayLost(text, t)) }
  useUndoToast.getState().show(t('browser.pick_lost'), copy, t('browser.pick_copy'), { persistent: true })
}

export async function deliverPicked(paneId: string, picked: Picked, t: TFunction): Promise<void> {
  const { page, hostId } = picked
  const text = elementMessage(picked, isLoopbackUrl(page) ? (hostId ? hostLabel(hostId, hostLookOf(hostId)) : THIS_MAC) : undefined)

  const targets = pickTargets(paneId, t)
  const here = targets.filter((target) => target.sameTab)
  const chosen = here.length === 1
    ? here[0].paneId
    : await window.electronAPI?.browserViewPickTarget?.(paneId, targets.map((target) => ({ id: target.paneId, label: target.label })), { label: t('browser.pick_copy'), text })
  // The menu can stay open for long: what was there may be gone.
  const target = targets.find((x) => x.paneId === chosen)
  if (!target || !isStillThere(paneId, hostId)) return
  const stillMeant = () => conversationAt(target.tabId, target.paneId) === target.conversation
  const lost = () => sayLost(text, t)
  if (!stillMeant()) return lost()
  insertIntoPane(target.paneId, text, stillMeant, lost)
  activateTabPane(target.tabId, target.paneId)
}
