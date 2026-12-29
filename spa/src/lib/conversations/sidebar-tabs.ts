// spa/src/lib/conversations/sidebar-tabs.ts — which sidebar tabs a host can show, and what each one draws. A tab needs its daemon
// capability (an old daemon does not declare it, so the icon is not drawn). P4b (search) will
// add a capability line to `useSidebarTabIds` and an entry to `SIDEBAR_CONTENT`.
import type { ComponentType } from 'react'
import { PromptsTab } from '../../components/deck/PromptsTab'
import { selectPromptsV1, useNexHostStore } from '../../stores/useNexHostStore'
import type { SidebarTab } from './sidebar-memory'

const NONE: SidebarTab[] = []
const PROMPTS: SidebarTab[] = ['prompts']

export function useSidebarTabIds(hostId: string): SidebarTab[] {
  return useNexHostStore(selectPromptsV1(hostId)) ? PROMPTS : NONE
}

export interface SidebarContentProps {
  paneKey: string
  binding: string
  hostId: string
  sessionId: string
  /** The chat column is under CHAT_MIN_W beside the content: a tab collapses the sidebar after a jump so the reader sees the chat. */
  narrow: boolean
}

export const SIDEBAR_CONTENT: Partial<Record<SidebarTab, ComponentType<SidebarContentProps>>> = { prompts: PromptsTab }
