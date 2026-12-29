// Esc at a permission prompt reaches the mod as an ordinary turn.complete (reason 'answer', isAborted false). What tells
// it apart: a tool came back refused and no Stop ran before the turn ended. Pure state, no `$` (it cannot cross an import).

export const REFUSED = "Error: The user doesn't want to proceed with this tool use"

// Only `result`: `text` is what a tool printed, which may quote the sentence.
export function isRefusal(r) {
  return typeof r?.result === 'string' && r.result.startsWith(REFUSED)
}

export function createTurnRefusal() {
  let refused = false // a main-turn tool was refused and no Stop has run since
  let inferred = '' // the turn judged interrupted, which a late Stop takes back
  let turn = 0 // which turn the two above are about; a hook that waited may come back in a later one
  const reset = () => { refused = false; inferred = ''; turn++ }
  return {
    turnStarted: reset,
    reset,
    turn: () => turn,
    toolReturned(at, e, r) {
      if (at === turn && !e.agentId && isRefusal(r)) refused = true
    },
    stopped(at) {
      if (at !== turn) return ''
      const id = inferred
      refused = false
      inferred = ''
      return id
    },
    turnCompleted(e) {
      const hit = refused && e.reason === 'answer' && !e.isAborted
      if (hit) inferred = e.turnId
      refused = false
      return hit
    },
  }
}
