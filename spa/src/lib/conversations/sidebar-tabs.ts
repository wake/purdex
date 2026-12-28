// spa/src/lib/conversations/sidebar-tabs.ts — which sidebar tabs a host can show. A tab needs its daemon capability (an old daemon
// does not declare it, so the icon is not drawn). P2 has no tab yet: P3c (prompts) and P4b (search) each add one line here.
import type { SidebarTab } from './sidebar-memory'

const NONE: SidebarTab[] = []

export function useSidebarTabIds(hostId: string): SidebarTab[] {
  void hostId
  return NONE
}
