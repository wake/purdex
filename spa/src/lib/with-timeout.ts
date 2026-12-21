/** Save, rename and their stat; a load gets half of it. */
export const FS_TIMEOUT_MS = 60_000

/** Runs `run` with a signal that is aborted, and a rejection with fsCode `timeout` is raised, when `ms` is up; the timer never outlives the call. */
export async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(Object.assign(new Error(`No answer within ${ms / 1000} s`), { fsCode: 'timeout' }))
    }, ms)
  })
  try {
    // Raced rather than trusted to honour the signal: a backend that ignores it would otherwise hold the caller forever.
    return await Promise.race([run(controller.signal), expired])
  } finally {
    clearTimeout(timer)
  }
}
