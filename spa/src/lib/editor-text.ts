import type { EditorEncoding } from '../stores/useEditorStore'

const BOM = [0xef, 0xbb, 0xbf]
// ignoreBOM keeps U+FEFF in the output, so we strip only a leading BOM ourselves and record it.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Strict UTF-8: null for anything that is not text (NUL bytes or invalid sequences), so it is never opened as a lossy buffer. */
export function decodeText(bytes: Uint8Array): { text: string; encoding: EditorEncoding } | null {
  if (bytes.includes(0)) return null
  const bom = BOM.every((b, i) => bytes[i] === b)
  try {
    const text = decoder.decode(bom ? bytes.subarray(3) : bytes)
    return { text, encoding: bom ? 'utf8-bom' : 'utf8' }
  } catch {
    return null
  }
}

export function encodeText(text: string, encoding: EditorEncoding): Uint8Array {
  const body = new TextEncoder().encode(text)
  if (encoding !== 'utf8-bom') return body
  const out = new Uint8Array(body.length + 3)
  out.set(BOM)
  out.set(body, 3)
  return out
}

const lenientDecoder = new TextDecoder('utf-8')

/** Lossy UTF-8 (invalid bytes become U+FFFD) for the read-only view of a non-text file; the result must never be written back. */
export function decodeLossy(bytes: Uint8Array): string {
  return lenientDecoder.decode(bytes)
}
