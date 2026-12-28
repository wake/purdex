// spa/src/components/deck/ToBottomButton.tsx — the round down-arrow floating at the bottom right of a transcript's scroll box
// (jump to latest). The caller owns the condition for showing it; this only draws it over the (relative) frame around the box.
import { ArrowDown } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'

export function ToBottomButton({ testId, onClick }: { testId: string; onClick: () => void }) {
  const label = useI18nStore((s) => s.t)('deck.to_bottom')
  return (
    <button type="button" data-testid={testId} aria-label={label} title={label} onClick={onClick}
      className="absolute bottom-3 right-4 z-20 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-border-subtle bg-surface-secondary text-text-secondary shadow hover:text-text-primary">
      <ArrowDown size={16} />
    </button>
  )
}
