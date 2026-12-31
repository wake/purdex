import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { Desktop } from '@phosphor-icons/react'
import { HostBadge } from './HostBadge'
import { browserHostId } from '../lib/browser-pane-open'
import { resolveHostBadge } from '../lib/host-color'
import { hostLabel, useHostLookResolver } from '../lib/host-look'
import { isLoopbackUrl } from '../lib/loopback-url'
import { normalizeUrl } from '../lib/url-utils'
import { useHostStore } from '../stores/useHostStore'
import { useI18nStore } from '../stores/useI18nStore'

/** Not a possible host id. */
const THIS_MAC = ''
const DEFAULT_LOOPBACK_TARGET = '' // this Mac

/**
 * Whose localhost a typed loopback url means: this Mac's or a host's. While `applies`, the url box's keys belong to
 * this list (`onKeyDown`, `pick`), so the box must not act on anything else it holds.
 */
export function useLoopbackTargets(value: string, onPick: (url: string, hostId?: string) => void) {
  const t = useI18nStore((s) => s.t)
  const hosts = useHostStore((s) => s.hosts)
  const hostOrder = useHostStore((s) => s.hostOrder)
  const lookOf = useHostLookResolver()
  const [picked, setPicked] = useState(DEFAULT_LOOPBACK_TARGET)
  const [dismissed, setDismissed] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const url = normalizeUrl(value)
  const hostIds = hostOrder.filter((id) => hosts[id] && browserHostId(id))
  const applies = url !== null && isLoopbackUrl(url) && hostIds.length > 0
  const open = applies && !dismissed
  const targets = [THIS_MAC, ...hostIds]
  // Forgotten, not just skipped: a host that comes back must not be selected by itself.
  if (!targets.includes(picked)) setPicked(DEFAULT_LOOPBACK_TARGET)
  const optionId = (target: string) => `${listId}-${target}`

  const pick = (target: string = open ? picked : DEFAULT_LOOPBACK_TARGET) => {
    if (url) onPick(url, target || undefined)
  }

  const onChange = () => {
    setDismissed(false)
    if (!open) setPicked(DEFAULT_LOOPBACK_TARGET)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      pick()
      return
    }
    if (!open) return
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (step) {
      e.preventDefault()
      setPicked(targets[Math.max(0, Math.min(targets.indexOf(picked) + step, targets.length - 1))])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setDismissed(true)
    }
  }

  const onFocus = () => setDismissed(false)
  const onBlur = (e: FocusEvent) => {
    // Still the active element: only the window lost the focus.
    if (document.activeElement !== e.currentTarget) setDismissed(true)
  }

  useEffect(() => {
    // Not scrollIntoView: that also scrolls the New Tab column, and the box out of sight.
    const list = listRef.current
    const el = document.getElementById(`${listId}-${picked}`)
    if (!open || !list || !el) return
    const bottom = el.offsetTop + el.offsetHeight
    if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
  }, [open, picked, listId])

  const row = (target: string) => {
    const look = target === THIS_MAC ? null : lookOf(target)
    const badge = look && resolveHostBadge(look, 'console')
    return (
      <div
        key={target}
        id={optionId(target)}
        role="option"
        aria-selected={target === picked}
        onMouseEnter={() => setPicked(target)}
        onClick={() => pick(target)}
        className={`flex items-center gap-2 text-xs px-3 py-1.5 cursor-pointer transition-colors ${
          target === picked ? 'bg-surface-hover text-text-primary' : 'text-text-secondary'
        }`}
      >
        {badge ? (
          <HostBadge colors={badge.colors} icon={badge.icon} iconWeight={badge.iconWeight} box={16} inset={2} radius={4} lineColor="host" bright />
        ) : (
          <Desktop size={16} className="flex-shrink-0" />
        )}
        <span className="flex-shrink-0">{look ? hostLabel(target, look) : t('browser.this_mac')}</span>
        <span className="truncate text-text-muted">{url}</span>
      </div>
    )
  }

  return {
    applies,
    onChange,
    onFocus,
    onKeyDown,
    pick,
    inputProps: {
      onBlur,
      role: 'combobox',
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open ? optionId(picked) : undefined,
    },
    list: open && (
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        onMouseDown={(e) => e.preventDefault()}
        aria-label={t('browser.provider_label')}
        className="absolute right-2 mt-1 bg-surface-elevated border border-border-default rounded-md shadow-lg max-h-48 overflow-y-auto z-10"
        style={{ left: `${8 + 16 + 8}px` }}
      >
        {targets.map(row)}
      </div>
    ),
  }
}
