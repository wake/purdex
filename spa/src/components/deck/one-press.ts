import type { KeyboardEvent } from 'react'

/** For a button's onKeyDown: a held Enter clicks it on every auto-repeat, so a repeat is refused and the hold stays one press. */
export function onePress(e: KeyboardEvent) {
  if (e.repeat && e.key === 'Enter') e.preventDefault()
}
