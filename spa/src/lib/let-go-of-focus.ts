// spa/src/lib/let-go-of-focus.ts — what a box that is about to be hidden or removed does first (TabContent's TabSlot, the sidebar slot).

/** Blurs the focused element and clears the selection, each only if it is inside `container`. */
export function letGoOfFocusWithin(container: HTMLElement): void {
  const focused = document.activeElement
  // HTML or SVG: both have blur().
  if (focused && container.contains(focused) && 'blur' in focused) (focused as HTMLElement).blur()
  const sel = document.getSelection()
  if (sel && sel.rangeCount > 0 && (container.contains(sel.anchorNode) || container.contains(sel.focusNode))) {
    sel.removeAllRanges()
  }
}
