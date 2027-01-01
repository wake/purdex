// spa/src/lib/open-panes.ts — which panes are open: on screen, or parked with a world that can come back.
import { useLocalProfilesStore } from '../stores/useLocalProfilesStore'
import { useTabStore } from '../stores/useTabStore'
import { scanPaneTree } from './pane-tree'

type Tabs = ReturnType<typeof useTabStore.getState>['tabs']

function addPaneIds(into: Set<string>, tabs: Tabs): void {
  for (const tab of Object.values(tabs)) scanPaneTree(tab.layout, (pane) => into.add(pane.id))
}

/** Every pane of an open tab: on screen, or parked in the master's / a slave's world (a profile switch parks the old world, and it can come back). */
export function openPaneIds(): Set<string> {
  const ids = new Set<string>()
  addPaneIds(ids, useTabStore.getState().tabs)
  const p = useLocalProfilesStore.getState()
  if (p.parkedMaster) addPaneIds(ids, p.parkedMaster.tabs)
  for (const slave of Object.values(p.slaves)) if (slave.world) addPaneIds(ids, slave.world.tabs)
  return ids
}
