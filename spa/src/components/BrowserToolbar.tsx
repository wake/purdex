import { useState, useRef, useCallback, useEffect } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowClockwise,
  X,
  CursorClick,
  DotsThree,
} from '@phosphor-icons/react'
import { HostBadge } from './HostBadge'
import { resolveHostBadge } from '../lib/host-color'
import { hostLabel, useHostLook } from '../lib/host-look'
import { normalizeUrl } from '../lib/url-utils'
import { useHostStore } from '../stores/useHostStore'
import { useI18nStore } from '../stores/useI18nStore'

export interface BrowserToolbarProps {
  paneId: string
  url: string
  /** A host pane: whose localhost the address bar means. */
  hostId?: string
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  onGoBack: () => void
  onGoForward: () => void
  onReload: () => void
  onStop: () => void
  onNavigate: (url: string) => void
  picking?: boolean
  /** Starts an element pick, or ends the one under way. Absent: no button. */
  onPick?: () => void
  /** There is no page to pick from. */
  pickDisabled?: boolean
  /** `at`: the "⋯" button's bottom-left corner. Absent: no button. */
  onMenu?: (at: { x: number; y: number }) => void
  /** Cmd-L: called before the address bar takes the focus, which it cannot while the keyboard is in the page. */
  onFocusUrl?: () => void
}

export function BrowserToolbar({
  paneId,
  url,
  hostId,
  canGoBack,
  canGoForward,
  isLoading,
  onGoBack,
  onGoForward,
  onReload,
  onStop,
  onNavigate,
  picking = false,
  onPick,
  pickDisabled,
  onMenu,
  onFocusUrl,
}: BrowserToolbarProps) {
  const t = useI18nStore((s) => s.t)
  const [editValue, setEditValue] = useState('')
  const [isEditing, setIsEditing] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // When not editing, display the prop URL directly. When editing, show editValue.
  const displayValue = isEditing ? editValue : url

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        const normalized = normalizeUrl(editValue)
        if (normalized) {
          onNavigate(normalized)
          setIsEditing(false)
          inputRef.current?.blur()
        }
      } else if (e.key === 'Escape') {
        setIsEditing(false)
        inputRef.current?.blur()
      }
    },
    [editValue, onNavigate],
  )

  useEffect(() => {
    const handler = (e: Event) => {
      if ((e as CustomEvent).detail !== paneId) return
      onFocusUrl?.()
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    document.addEventListener('browser:focus-url', handler)
    return () => document.removeEventListener('browser:focus-url', handler)
  }, [paneId, onFocusUrl])

  const navBtnClass = 'p-1 rounded hover:bg-surface-hover disabled:opacity-30 transition-colors'

  return (
    <div className="flex items-center gap-1 px-2 py-1 border-b border-border-subtle bg-surface-secondary">
      <button
        aria-label="Go back"
        className={navBtnClass}
        disabled={!canGoBack}
        onClick={onGoBack}
      >
        <ArrowLeft size={16} />
      </button>
      <button
        aria-label="Go forward"
        className={navBtnClass}
        disabled={!canGoForward}
        onClick={onGoForward}
      >
        <ArrowRight size={16} />
      </button>
      {isLoading ? (
        <button
          aria-label="Stop"
          className={navBtnClass}
          onClick={onStop}
        >
          <X size={16} />
        </button>
      ) : (
        <button
          aria-label="Reload"
          className={navBtnClass}
          onClick={onReload}
        >
          <ArrowClockwise size={16} />
        </button>
      )}

      {hostId && <ToolbarHost hostId={hostId} />}

      <input
        ref={inputRef}
        role="textbox"
        className="min-w-0 flex-1 mx-1 px-2 py-0.5 rounded bg-surface-input text-xs font-mono text-text-primary outline-none focus:border-border-active focus:ring-1 focus:ring-border-active"
        value={displayValue}
        onChange={(e) => { setEditValue(e.target.value); setIsEditing(true) }}
        onFocus={() => { setEditValue(url); setIsEditing(true); inputRef.current?.select() }}
        onBlur={() => setIsEditing(false)}
        onKeyDown={handleKeyDown}
      />

      {onPick && (
        <button
          aria-label={t('browser.pick')}
          title={t('browser.pick')}
          aria-pressed={picking}
          className={picking ? 'p-1 rounded bg-accent/50' : navBtnClass}
          disabled={pickDisabled}
          onClick={onPick}
        >
          <CursorClick size={16} />
        </button>
      )}

      {onMenu && (
        <button
          aria-label="More"
          className={navBtnClass}
          onClick={(e) => {
            const { left, bottom } = e.currentTarget.getBoundingClientRect()
            onMenu({ x: left, y: bottom })
          }}
        >
          <DotsThree size={16} weight="bold" />
        </button>
      )}
    </div>
  )
}

/** Nothing for a removed host: the load error says it was not found. */
function ToolbarHost({ hostId }: { hostId: string }) {
  const known = useHostStore((s) => Object.hasOwn(s.hosts, hostId))
  const look = useHostLook(hostId)
  if (!known) return null
  const name = hostLabel(hostId, look)
  const badge = resolveHostBadge(look, 'console')
  return (
    <span role="img" aria-label={name} title={name} className="ml-1 inline-flex">
      <HostBadge colors={badge.colors} icon={badge.icon} iconWeight={badge.iconWeight} box={18} inset={2} radius={4} lineColor="host" bright />
    </span>
  )
}
