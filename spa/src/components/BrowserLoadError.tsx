import { GlobeX } from '@phosphor-icons/react'
import { useI18nStore } from '../stores/useI18nStore'
import { useHostStore } from '../stores/useHostStore'
import { hostLabel, useHostLook } from '../lib/host-look'
import { loadErrorReason } from '../lib/browser-load-error'

interface Props {
  error: { code: number; url: string; reason?: string }
  /** The host pane's host: only then does `reason` say anything. */
  hostId?: string
  onRetry: () => void
}

// What the host's own connection ran into; any other reason ('other', one from a newer App) gets the general text.
const HOST_REASON_KEYS = new Map([
  ['port-closed', 'browser.error.port_closed'],
  ['host-offline', 'browser.error.host_offline'],
  ['unauthorized', 'browser.error.unauthorized'],
  ['unsupported', 'browser.error.unsupported'],
  ['host-missing', 'browser.error.host_missing'],
  ['https-loopback', 'browser.error.https_loopback'],
])

export function BrowserLoadError({ error, hostId, onRetry }: Props) {
  const t = useI18nStore((s) => s.t)
  const host = useHostStore((s) => (hostId !== undefined && Object.hasOwn(s.hosts, hostId) ? s.hosts[hostId] : undefined))
  const look = useHostLook(host?.id ?? null)

  const message = () => {
    const key = hostId === undefined ? undefined : HOST_REASON_KEYS.get(error.reason ?? '')
    const general = () => t(`browser.error.${loadErrorReason(error.code)}`, { code: String(error.code) })
    if (!key) return general()
    if (error.reason === 'https-loopback') return t(key)
    if (!host) return t('browser.error.host_missing')
    if (!URL.canParse(error.url)) return general()
    const { port, protocol } = new URL(error.url)
    // Main has not got a host the SPA still lists (just added, or skipped): it cannot be reached, not "not found".
    return t(error.reason === 'host-missing' ? 'browser.error.host_offline' : key, {
      host: hostLabel(host.id, look),
      port: port || (protocol === 'https:' ? '443' : '80'),
    })
  }

  return (
    <div className="flex flex-col items-center justify-center h-full w-full p-8 text-center">
      <GlobeX size={48} className="text-zinc-500 mb-4" />
      <p className="text-sm text-zinc-400 mb-3">
        {message()}
      </p>
      <p className="max-w-full mb-3 text-xs text-zinc-500 break-all line-clamp-3">{error.url}</p>
      <button type="button" onClick={onRetry} className="text-sm text-accent-base hover:underline cursor-pointer">
        {t('browser.error.retry')}
      </button>
    </div>
  )
}
