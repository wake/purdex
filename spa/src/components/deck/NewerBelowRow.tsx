// spa/src/components/deck/NewerBelowRow.tsx — after the last turn of a history window (deck and chat): newer messages exist, and the
// row goes back to them (#4567); while the next page is read it says so instead. No count: `totalTurns` does not grow while the window is detached.
import { ArrowDown } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'

export function NewerBelowRow({ testId, loading, onClick }: { testId: string; loading?: boolean; onClick: () => void }) {
  const t = useI18nStore((s) => s.t)
  return (
    <button type="button" data-testid={testId} onClick={onClick} className="flex w-full cursor-pointer items-center gap-2 deck-t-down text-text-muted hover:text-text-primary">
      <ArrowDown size={12} />
      <span>{t(loading ? 'deck.loading' : 'deck.newer_below')}</span>
      <span className="text-accent">{t('deck.to_bottom')}</span>
    </button>
  )
}
