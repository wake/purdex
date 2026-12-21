import { useEffect, useState, type ComponentType } from 'react'
import { useI18nStore } from '../../stores/useI18nStore'

const BOX = 'flex-1 flex items-center justify-center text-text-muted text-xs'

/** Like `lazy` + `Suspense`, but a failed chunk stays in this box with a retry instead of reaching the app-level ErrorBoundary. */
export function loadable<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let loaded: ComponentType<P> | null = null
  return function Loadable(props: P) {
    const t = useI18nStore((s) => s.t)
    const [Comp, setComp] = useState<ComponentType<P> | null>(() => loaded)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
      let alive = true
      // Another instance may have loaded it since this one rendered.
      const pending = loaded ? Promise.resolve(loaded) : load()
      pending.then(
        (c) => { loaded = c; if (alive) setComp(() => c) },
        () => { if (alive) setFailed(true) },
      )
      return () => { alive = false }
    }, [attempt])

    if (Comp) return <Comp {...props} />
    if (failed) {
      return (
        <div className={`${BOX} flex-col gap-2`}>
          <div>{t('editor.load_error.chunk')}</div>
          <button
            type="button"
            onClick={() => { setFailed(false); setAttempt((n) => n + 1) }}
            className="rounded-md bg-accent px-3 py-1.5 text-xs text-text-inverse hover:bg-accent-hover"
          >
            {t('editor.load_error.retry')}
          </button>
        </div>
      )
    }
    return <div className={BOX}>Loading editor...</div>
  }
}
