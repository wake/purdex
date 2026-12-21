import type { FileSource } from '../types/fs'

export function bufferKey(source: FileSource, filePath: string): string {
  if (source.type === 'daemon') return `daemon:${source.hostId}:${filePath}`
  return `${source.type}:${filePath}`
}

/** The path of an In-App buffer key; null for any other source. */
export function inAppPathOf(key: string): string | null {
  return key.startsWith('inapp:') ? key.slice('inapp:'.length) : null
}
