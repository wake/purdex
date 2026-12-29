// spa/src/lib/conversations/sidebar-tabs.ts — which sidebar tabs a host can show, and what each one draws. A tab needs its daemon
// capability (an old daemon does not declare it, so the icon is not drawn).
import type { ComponentType } from 'react'
import { PromptsTab } from '../../components/deck/PromptsTab'
import { SearchTab } from '../../components/deck/SearchTab'
import { selectPromptsV1, selectSearchV1, useNexHostStore } from '../../stores/useNexHostStore'
import type { SidebarTab } from './sidebar-memory'

const NONE: SidebarTab[] = []
const PROMPTS: SidebarTab[] = ['prompts']
const SEARCH: SidebarTab[] = ['search']
const BOTH: SidebarTab[] = ['prompts', 'search']

export function useSidebarTabIds(hostId: string): SidebarTab[] {
  const prompts = useNexHostStore(selectPromptsV1(hostId))
  const search = useNexHostStore(selectSearchV1(hostId))
  return prompts ? (search ? BOTH : PROMPTS) : search ? SEARCH : NONE
}

export interface SidebarContentProps {
  paneKey: string
  binding: string
  hostId: string
  sessionId: string
  /** The chat column is under CHAT_MIN_W beside the content: a tab collapses the sidebar after a jump so the reader sees the chat. */
  narrow: boolean
  /** Beside the chat, not the deck: the two draw different search units. Told, not looked up: the sidebar may stand outside its pane. */
  chat: boolean
}

export const SIDEBAR_CONTENT: Partial<Record<SidebarTab, ComponentType<SidebarContentProps>>> = { prompts: PromptsTab, search: SearchTab }
