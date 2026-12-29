import { createContext } from 'react'

/** The box beside the tab bar and the content (`TabArea`) a lone pane's right sidebar draws into; null outside it. */
export const SidebarSlotContext = createContext<HTMLElement | null>(null)
