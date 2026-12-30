// The look and the keys of a ⌘F bar: input, count, previous / next and close. Enter = next, Shift+Enter = previous, Esc = close.
// What is searched, and how, is the caller's (deck/FindBar, BrowserFindBar).
import { useEffect, useRef, type KeyboardEvent } from 'react'
import { CaretDown, CaretUp, MagnifyingGlass, X } from '@phosphor-icons/react'
import { useI18nStore } from '../stores/useI18nStore'

interface FindBarFrameProps {
  query: string
  onQueryChange: (value: string) => void
  placeholder: string
  maxLength?: number
  count: string
  /** Whether previous / next are enabled. */
  canStep: boolean
  onStep: (delta: 1 | -1) => void
  onClose: () => void
  /** A change takes the focus and selects the text, and so does mounting, unless `autoFocus` is false. */
  focus: number
  autoFocus?: boolean
}

const BUTTON = 'p-1 rounded text-text-muted hover:text-text-primary hover:bg-surface-hover disabled:opacity-40 disabled:pointer-events-none'

export function FindBarFrame({ query, onQueryChange, placeholder, maxLength, count, canStep, onStep, onClose, focus, autoFocus = true }: FindBarFrameProps) {
  const t = useI18nStore((s) => s.t)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!autoFocus) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focus, autoFocus])

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return
    // An IME's Enter commits the composition; it is not a search step.
    if (e.nativeEvent.isComposing) return
    e.preventDefault()
    onStep(e.shiftKey ? -1 : 1)
  }

  // Escape anywhere in the bar — the input or a button.
  const onBarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape') return
    // An IME's Escape cancels the composition.
    if (e.nativeEvent.isComposing) return
    // Already handled — a dialog above takes Escape in the capture phase and marks it: one Escape closes one thing.
    if (e.defaultPrevented) return
    e.preventDefault()
    e.stopPropagation()
    onClose()
  }

  return (
    <div data-testid="find-bar" role="search" onKeyDown={onBarKeyDown} className="shrink-0 border-b border-border-subtle bg-surface-secondary">
      <div className="flex items-center gap-1.5 px-3 py-1">
        <MagnifyingGlass size={14} className="shrink-0 text-text-muted" />
        <input
          ref={inputRef}
          data-testid="find-input"
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder={placeholder}
          maxLength={maxLength}
          aria-label={placeholder}
          className="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-muted [&::-webkit-search-cancel-button]:hidden"
        />
        {/* Always mounted: a live region added with its text is not announced. */}
        <span data-testid="find-count" aria-live="polite" className="shrink-0 text-xs tabular-nums text-text-muted">{count}</span>
        <button type="button" data-testid="find-prev" className={BUTTON} disabled={!canStep} onClick={() => onStep(-1)}
          title={t('room.search.prev')} aria-label={t('room.search.prev')}>
          <CaretUp size={14} />
        </button>
        <button type="button" data-testid="find-next" className={BUTTON} disabled={!canStep} onClick={() => onStep(1)}
          title={t('room.search.next')} aria-label={t('room.search.next')}>
          <CaretDown size={14} />
        </button>
        <button type="button" data-testid="find-close" className={BUTTON} onClick={onClose}
          title={t('room.search.close')} aria-label={t('room.search.close')}>
          <X size={14} />
        </button>
      </div>
    </div>
  )
}
