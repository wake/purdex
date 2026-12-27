// electron/link-preview-image.ts — decides what an image is from its first bytes only. The bytes come from a page we do
// not trust and this runs in the main process, so nothing here decodes an image (no nativeImage, no decoder): MIME and
// size are read by hand from the header, and anything unreadable, truncated or over MAX_IMAGE_PIXELS_SIDE is null.
export const MAX_IMAGE_PIXELS_SIDE = 2048

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export interface SniffedImage { mime: ImageMime; width: number; height: number }

const be16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const le16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8)
const le32 = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0
const be32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
const tag = (b: Uint8Array, i: number, s: string) => { for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false; return true }

type Size = [number, number] | null

function png(b: Uint8Array): Size {
  return b.length >= 24 && tag(b, 12, 'IHDR') ? [be32(b, 16), be32(b, 20)] : null
}
function gif(b: Uint8Array): Size {
  return b.length >= 10 ? [le16(b, 6), le16(b, 8)] : null
}
function jpeg(b: Uint8Array): Size {
  const n = b.length
  let i = 2
  for (;;) {
    if (i >= n || b[i] !== 0xff) return null
    while (i < n && b[i] === 0xff) i++ // fill bytes
    if (i >= n) return null
    const m = b[i++]
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue // TEM, RST: no length
    if (m === 0x00 || m === 0xd8 || m === 0xd9 || m === 0xda) return null // stuffed 00, SOI again, EOI, SOS before any SOF
    if (i + 2 > n) return null
    const len = be16(b, i)
    if (len < 2 || i + len > n) return null
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return len >= 8 ? [be16(b, i + 5), be16(b, i + 3)] : null
    i += len
  }
}
function webp(b: Uint8Array): Size {
  const n = b.length
  if (n < 20 || !tag(b, 8, 'WEBP') || le32(b, 4) < 12 || le32(b, 4) + 8 > n) return null
  const size = le32(b, 16)
  if (size > n - 20) return null
  if (tag(b, 12, 'VP8 ')) {
    if (size < 10 || (b[20] & 1) !== 0 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return [le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff]
  }
  if (tag(b, 12, 'VP8L')) {
    if (size < 5 || b[20] !== 0x2f) return null
    const bits = le32(b, 21)
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
  }
  if (tag(b, 12, 'VP8X')) {
    if (size < 10) return null
    return [(b[24] | (b[25] << 8) | (b[26] << 16)) + 1, (b[27] | (b[28] << 8) | (b[29] << 16)) + 1]
  }
  return null
}

export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  let mime: ImageMime
  let size: Size
  if (bytes.length >= 8 && bytes[0] === 0x89 && tag(bytes, 1, 'PNG') && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) { mime = 'image/png'; size = png(bytes) }
  else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) { mime = 'image/jpeg'; size = jpeg(bytes) }
  else if (tag(bytes, 0, 'GIF87a') || tag(bytes, 0, 'GIF89a')) { mime = 'image/gif'; size = gif(bytes) }
  else if (tag(bytes, 0, 'RIFF') && tag(bytes, 8, 'WEBP')) { mime = 'image/webp'; size = webp(bytes) }
  else return null
  if (!size) return null
  const [width, height] = size
  if (width < 1 || height < 1 || width > MAX_IMAGE_PIXELS_SIDE || height > MAX_IMAGE_PIXELS_SIDE) return null
  return { mime, width, height }
}

/** `mime` is what sniffImage read from the bytes, never a response's Content-Type. */
export function toDataUrl(bytes: Uint8Array, mime: ImageMime): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}
