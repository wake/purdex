import { useEffect, useRef } from 'react'

interface Props {
  initial: string
  error?: string
  label: string
  /** Select only the part before the extension on mount (rename). */
  selectStem?: boolean
  /** A blur cancels unless this says the typed name is worth keeping (a tab switch can blur the box as it goes). */
  keepOnBlur: (value: string) => boolean
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  onCancel: () => void
}

/** The inline name box of a new or renamed row. Its keys never reach the tree's own handler. */
export function FileTreeInput({ initial, error, label, selectStem, keepOnBlur, onChange, onSubmit, onCancel }: Props) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, selectStem && dot > 0 ? dot : initial.length)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selection on mount only
  }, [])
  return (
    <span className="relative flex-1 min-w-0">
      <input
        ref={ref}
        aria-label={label}
        defaultValue={initial}
        onChange={(e) => onChange(e.currentTarget.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') { e.preventDefault(); onSubmit(e.currentTarget.value) }
          else if (e.key === 'Escape') { e.preventDefault(); onCancel() }
        }}
        onBlur={(e) => { if (!keepOnBlur(e.currentTarget.value)) onCancel() }}
        onClick={(e) => e.stopPropagation()}
        className="w-full bg-surface-primary border border-border-subtle rounded px-1 text-xs text-text-primary outline-none focus:border-accent"
      />
      {error && <span role="alert" className="absolute left-0 top-full z-10 whitespace-nowrap rounded bg-surface-primary px-1 text-xs text-status-error">{error}</span>}
    </span>
  )
}
