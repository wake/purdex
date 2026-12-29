// spa/src/components/TabArea.tsx — the tab bar over the content, with a second column beside BOTH: the slot the right sidebar is
// portaled into (spec 2026-12-30-right-sidebar-adjust §3). The content spans the two columns, so its width — and the terminal's —
// never changes; the sidebar leaves a gap of its own width in the pane, which the slot covers.
import { useState, type ReactNode } from 'react'
import { SidebarSlotContext } from './sidebar-slot'

export function TabArea({ bar, children }: { bar: ReactNode; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  return (
    <SidebarSlotContext.Provider value={slot}>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,auto)] grid-rows-[auto_minmax(0,1fr)]">
        {bar && <div className="col-start-1 row-start-1 min-w-0">{bar}</div>}
        <div className="relative col-span-2 col-start-1 row-start-2 flex min-h-0 min-w-0 overflow-hidden">{children}</div>
        {/* Over the pane's gap by DOM order alone: a pane's own overlays (the drop frame, z-10) and the team panel stay above. Empty: no width. */}
        <div ref={setSlot} data-testid="sidebar-slot" className="relative z-0 col-start-2 row-span-2 row-start-1 flex min-h-0 min-w-0" />
      </div>
    </SidebarSlotContext.Provider>
  )
}
