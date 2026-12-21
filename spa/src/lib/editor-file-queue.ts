export interface FileJobContext {
  /** The buffer key and path as of NOW: a rename ahead in the line may have moved them since the job was queued. */
  key: string
  filePath: string
  /** Call once a rename has succeeded: the same line then also answers to the new key. */
  moveTo(key: string, filePath: string): void
  /** Resolves when the line under `key` is done, unless that is this very line. */
  waitForKey(key: string): Promise<void>
}

interface Line { key: string; filePath: string; keys: Set<string>; tail: Promise<void>; pending: number }

const lines = new Map<string, Line>()
const noop = () => {}

/**
 * Saves and renames of one file take turns: two writes in flight can land in either order, and a rename must not
 * let an earlier save recreate the old path. The line is an object, not a key, so a rename can move it.
 * shortcut: a line created under the new key while a rename is in flight is replaced by the renamed one, not merged; saves need a buffer there first, so it needs two panes racing, until that shows up.
 */
export function enqueueFileJob<T>(key: string, filePath: string, job: (ctx: FileJobContext) => Promise<T>): Promise<T> {
  let line = lines.get(key)
  if (!line) {
    line = { key, filePath, keys: new Set([key]), tail: Promise.resolve(), pending: 0 }
    lines.set(key, line)
  }
  const own = line
  const ctx: FileJobContext = {
    get key() { return own.key },
    get filePath() { return own.filePath },
    moveTo(nextKey, nextPath) {
      own.key = nextKey
      own.filePath = nextPath
      own.keys.add(nextKey)
      lines.set(nextKey, own)
    },
    waitForKey: (other) => {
      const there = lines.get(other)
      return there && there !== own ? there.tail : Promise.resolve()
    },
  }
  // An idle line starts the job in the same tick: the naming popover opens from inside a save and tests rely on it being synchronous.
  const run = own.pending ? own.tail.then(() => job(ctx)) : job(ctx)
  own.pending++
  const settled = run.then(noop, noop)
  own.tail = settled
  void settled.then(() => {
    if (--own.pending > 0) return
    for (const k of own.keys) if (lines.get(k) === own) lines.delete(k)
  })
  return run
}
