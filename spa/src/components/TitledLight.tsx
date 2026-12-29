import type { ReactNode } from 'react'

/** Gives a light a tooltip and accessible name without moving it: a `display: contents` wrapper, or nothing when there is nothing to say. */
export function TitledLight({ title, children }: { title: string | undefined; children: ReactNode }) {
  if (!title) return children
  return <span role="img" aria-label={title} title={title} style={{ display: 'contents' }}>{children}</span>
}
