import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'

const MAX_NAME_BYTES = 200
const MAX_EXT_BYTES = 20

// The page chooses `raw`: the result is always a plain, visible file name. `n` > 0 adds " (n)".
export function safeFileName(raw: string, n = 0): string {
  const clean =
    raw
      .replace(/[/\\:]/g, '_')
      .replace(/\p{C}/gu, '')
      // The "_.._" case is what is left of "../../" once Chromium has replaced the slashes.
      .replace(/^(?:[\s.]|_(?=\.))+/, '') || 'download'
  let ext = extname(clean)
  if (Buffer.byteLength(ext.slice(1)) > MAX_EXT_BYTES) ext = ''
  const tail = (n ? ` (${n})` : '') + ext
  let room = MAX_NAME_BYTES - Buffer.byteLength(tail)
  let stem = ''
  // By code point, so no character is cut in half.
  for (const char of clean.slice(0, clean.length - ext.length)) {
    room -= Buffer.byteLength(char)
    if (room < 0) break
    stem += char
  }
  return stem + tail
}

// Saves `tmp` into `dir` without ever replacing a file, and removes `tmp` whatever happens.
export async function saveToDownloads(tmp: string, name: string, dir: string): Promise<{ path: string; markError?: unknown }> {
  const hidden = join(dir, `.purdex-${randomUUID()}`)
  try {
    await copyFile(tmp, hidden, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    // Chromium leaves downloads unquarantined; mark before the file gets a visible name.
    const quarantine = `0083;${Math.floor(Date.now() / 1000).toString(16)};Purdex;`
    const markError: unknown = await promisify(execFile)('/usr/bin/xattr', ['-w', 'com.apple.quarantine', quarantine, hidden]).then(
      () => undefined,
      (err: unknown) => err,
    )
    for (let n = 0; ; n++) {
      const path = join(dir, safeFileName(name, n))
      try {
        // link, not rename: rename would overwrite.
        await link(hidden, path)
        return markError ? { path, markError } : { path }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n === 99) throw err
      }
    }
  } finally {
    await Promise.allSettled([unlink(hidden), unlink(tmp)])
  }
}
