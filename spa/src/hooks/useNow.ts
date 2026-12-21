// spa/src/hooks/useNow.ts — re-renders the caller every `ms` so "resets in" ages without a new snapshot arriving.
import { useEffect, useState } from 'react'

export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}
