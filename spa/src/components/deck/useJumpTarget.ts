// spa/src/components/deck/useJumpTarget.ts — fulfils a pane's jump request (lib/conversations/jump-memory): open what hides the item,
// centre it in the box, stop the follow from pulling the reader back to the end, and clear the request. The item is looked for by its
// `data-search-unit`, else by the turn that holds it. It is a layout effect, so it runs before the view's follow effect,
// and `release()` keeps the follow from pulling the reader back to the end. Call it AFTER useOlderTurns: that hook's place-keeping is a
// layout effect too, and must not undo the jump.
import { useLayoutEffect, useRef } from 'react'
import { clearJump, useJumpState, type JumpRequest } from '../../lib/conversations/jump-memory'
import type { SearchUnit } from '../../lib/nex/transcript-search'
import type { FoldStore } from '../room/fold-context'

/** Frames to wait for the element to be drawn before giving up. */
export const JUMP_MAX_FRAMES = 20

interface Args {
  key: string
  box: HTMLElement | null
  /** The view's search units; called only while a request is pending. */
  units: () => SearchUnit[]
  fold: FoldStore
  /** The view's `scroll.release`: the reader stays where the jump put them. */
  release: () => void
  /** Changes when the doc is another window: the item may be drawn now. */
  generation: number
}

function findElement(box: HTMLElement, jump: JumpRequest): HTMLElement | null {
  for (const el of box.querySelectorAll<HTMLElement>('[data-search-unit]')) if (el.dataset.searchUnit === jump.unitId) return el
  for (const el of box.querySelectorAll<HTMLElement>('[data-turn-index]')) if (el.dataset.turnIndex === String(jump.turnIndex)) return el
  return null
}

export function useJumpTarget({ key, box, units, fold, release, generation }: Args): void {
  const jump = useJumpState(key)
  const latest = useRef({ units, release })
  latest.current = { units, release }
  useLayoutEffect(() => {
    if (!jump || !box) return
    let frames = 0
    let raf = 0
    const attempt = () => {
      const unit = latest.current.units().find((u) => u.id === jump.unitId)
      if (unit && unit.reveal.some((k) => !fold.isExpanded(k))) {
        fold.expand(unit.reveal) // the fold store changing runs this effect again
        return
      }
      const el = findElement(box, jump)
      if (el) {
        const r = el.getBoundingClientRect()
        const b = box.getBoundingClientRect()
        box.scrollTop += r.top - b.top - (b.height - r.height) / 2
        latest.current.release()
        clearJump(key, jump.seq)
        return
      }
      if (++frames >= JUMP_MAX_FRAMES) { clearJump(key, jump.seq); return }
      raf = requestAnimationFrame(attempt)
    }
    attempt()
    return () => cancelAnimationFrame(raf)
  }, [jump, box, fold, generation, key])
}
