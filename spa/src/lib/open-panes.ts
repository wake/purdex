// spa/src/lib/open-panes.ts — which tabs and panes are open: on screen, or parked with a world that can come back.
import { useWorkspaceStore } from '../features/workspace/store'
import { useLocalProfilesStore } from '../stores/useLocalProfilesStore'
import { useTabStore } from '../stores/useTabStore'
import type { Tab } from '../types/tab'
import { scanPaneTree } from './pane-tree'
import { readMasterWorld } from './profile/master-world'

/** Every open tab: on screen, or parked in the master's / a slave's world (a profile switch parks the old world, and it can come back). */
export function openTabs(): Tab[] {
  const p = useLocalProfilesStore.getState()
  const parked = [p.parkedMaster, ...Object.values(p.slaves).map((slave) => slave.world)]
  return [useTabStore.getState().tabs, ...parked.map((world) => world?.tabs ?? {})].flatMap((tabs) => Object.values(tabs))
}

/** Every pane of an open tab. */
export function openPaneIds(): Set<string> {
  const ids = new Set<string>()
  for (const tab of openTabs()) scanPaneTree(tab.layout, (pane) => ids.add(pane.id))
  return ids
}

/**
 * `prune` gets the open tabs after any change of them, to drop what it keeps for the others. Subscriptions, not a hook in the
 * close paths: a world is also replaced wholesale (rehydrate, Profile Sync, a switch). A change only SCHEDULES the look: a switch
 * writes three stores, and between two of them (or of its rollback) the world about to be shown is neither on screen nor parked.
 * Another window's switch arrives store by store, each in its own task, so nothing is judged until the three agree; the last one
 * to arrive asks again. Nor before tabs and profiles have hydrated. Returns the uninstall function.
 */
export function watchOpenTabs(prune: (tabs: Tab[]) => void): () => void {
  let scheduled = false
  let stopped = false
  const check = () => {
    scheduled = false
    if (stopped) return
    // An empty tab world is real after the last tab closed, but also what the store looks like before it has hydrated.
    if (Object.keys(useTabStore.getState().tabs).length === 0 && !useTabStore.persist.hasHydrated()) return
    if (!useLocalProfilesStore.persist.hasHydrated() || !readMasterWorld().settled) return
    prune(openTabs())
  }
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(check)
  }
  const offs = [
    useTabStore.subscribe((next, prev) => { if (next.tabs !== prev.tabs || next.worldEpoch !== prev.worldEpoch) schedule() }),
    useLocalProfilesStore.subscribe((next, prev) => {
      if (next.parkedMaster !== prev.parkedMaster || next.slaves !== prev.slaves || next.worldEpoch !== prev.worldEpoch) schedule()
    }),
    useWorkspaceStore.subscribe((next, prev) => { if (next.worldEpoch !== prev.worldEpoch) schedule() }),
    useTabStore.persist.onFinishHydration(schedule),
    useLocalProfilesStore.persist.onFinishHydration(schedule),
  ]
  return () => {
    stopped = true
    for (const off of offs) off()
  }
}
