import { GlobeX } from '@phosphor-icons/react'
import { useI18nStore } from '../stores/useI18nStore'
import { loadErrorReason } from '../lib/browser-load-error'

interface Props {
  error: { code: number; url: string }
  onRetry: () => void
}

export function BrowserLoadError({ error, onRetry }: Props) {
  const t = useI18nStore((s) => s.t)
  return (
    <div className="flex flex-col items-center justify-center h-full w-full p-8 text-center">
      <GlobeX size={48} className="text-zinc-500 mb-4" />
      <p className="text-sm text-zinc-400 mb-3">
        {t(`browser.error.${loadErrorReason(error.code)}`, { code: String(error.code) })}
      </p>
      <p className="max-w-full mb-3 text-xs text-zinc-500 break-all line-clamp-3">{error.url}</p>
      <button type="button" onClick={onRetry} className="text-sm text-accent-base hover:underline cursor-pointer">
        {t('browser.error.retry')}
      </button>
    </div>
  )
}
