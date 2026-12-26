import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { findPane } from './pane-tree'

/** The workspace whose tab holds `paneId`, or null: never guess the active one (same rule as StoragePane's own copy). */
export function resolveWorkspaceId(paneId: string): string | null {
  const { tabs } = useTabStore.getState()
  for (const [tabId, tab] of Object.entries(tabs)) {
    if (findPane(tab.layout, paneId)) return useWorkspaceStore.getState().findWorkspaceByTab(tabId)?.id ?? null
  }
  return null
}
