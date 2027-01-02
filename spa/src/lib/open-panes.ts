// spa/src/lib/open-panes.ts — which tabs and panes are open: on screen, or parked with a world that can come back.
import { useWorkspaceStore } from '../features/workspace/store'
import { useLocalProfilesStore } from '../stores/useLocalProfilesStore'
import { useTabStore } from '../stores/useTabStore'
import type { Tab } from '../types/tab'
import { scanPaneTree } from './pane-tree'
import { readMasterWorld, recoverUnsettledWorld } from './profile/master-world'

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
 * Can it be said which tabs are open? Not before tabs and profiles have hydrated. Nor while another window's switch arrives here
 * store by store, each in its own task: until the three agree, a world about to be shown may be neither on screen nor parked.
 * A notice that never comes would leave it so: looking asks storage once (`recoverUnsettledWorld`).
 */
export function openTabsSettled(): boolean {
  // An empty tab world is real after the last tab closed, but also what the store looks like before it has hydrated.
  if (Object.keys(useTabStore.getState().tabs).length === 0 && !useTabStore.persist.hasHydrated()) return false
  if (!useLocalProfilesStore.persist.hasHydrated()) return false
  const read = readMasterWorld()
  recoverUnsettledWorld(read)
  return read.settled
}

/**
 * `fn` runs after any write that may have changed the open tabs, or whether that can be said (`openTabsSettled`). It runs INSIDE
 * the write, and a switch makes three (and may roll them back): schedule the look, do not take it. Returns the uninstall function.
 */
export function onOpenTabsWrite(fn: () => void): () => void {
  const offs = [
    useTabStore.subscribe((next, prev) => { if (next.tabs !== prev.tabs || next.worldEpoch !== prev.worldEpoch) fn() }),
    useLocalProfilesStore.subscribe((next, prev) => {
      if (next.parkedMaster !== prev.parkedMaster || next.slaves !== prev.slaves || next.worldEpoch !== prev.worldEpoch) fn()
    }),
    useWorkspaceStore.subscribe((next, prev) => { if (next.worldEpoch !== prev.worldEpoch) fn() }),
    useTabStore.persist.onFinishHydration(fn),
    useLocalProfilesStore.persist.onFinishHydration(fn),
  ]
  return () => { for (const off of offs) off() }
}

/**
 * `prune` gets the open tabs once a change of them is complete, to drop what it keeps for the others. Subscriptions, not a hook
 * in the close paths: a world is also replaced wholesale (rehydrate, Profile Sync, a switch). Returns the uninstall function.
 */
export function watchOpenTabs(prune: (tabs: Tab[]) => void): () => void {
  let scheduled = false
  let stopped = false
  const off = onOpenTabsWrite(() => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (!stopped && openTabsSettled()) prune(openTabs())
    })
  })
  return () => {
    stopped = true
    off()
  }
}
