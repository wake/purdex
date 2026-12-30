// What one pane's page may open, and how often.

const WINDOW_MS = 10_000
// Far above a person's hand: it only stops a compromised renderer from flooding the link-click channel.
const MAX_CLICKS = 30

function limiter(max: number): () => boolean {
  const times: number[] = []
  return () => {
    const now = Date.now()
    while (times.length > 0 && now - times[0] >= WINDOW_MS) times.shift()
    if (times.length >= max) return false
    times.push(now)
    return true
  }
}

export interface PageWindows {
  /** Ask before acting on a link the user clicked: false from the 31st within 10 seconds. */
  allowClick(): boolean
}

export function attachPageWindows(): PageWindows {
  return { allowClick: limiter(MAX_CLICKS) }
}
