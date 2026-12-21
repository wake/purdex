// spa/src/lib/git-review/steps-done.ts — "a step finished" as a value that changes when one does. `<last turn index>:<its finished
// steps>`, compared for equality only (a sum would collide: turn 0 with one step and turn 1 with none). Older turns paged in
// above do not change it.
import type { PanelTurn } from '../conversations/panel-resolve'
import type { StepItem } from '../conversations/types'

export function stepsDone(turns: PanelTurn[]): string {
  const last = turns[turns.length - 1]
  if (!last) return ''
  return `${last.index}:${last.items.filter((i) => i.type === 'step' && (i as StepItem).status !== 'running').length}`
}
