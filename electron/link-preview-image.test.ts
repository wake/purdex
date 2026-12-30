import { describe, it, expect } from 'vitest'
import { sniffImage, toDataUrl, MAX_IMAGE_PIXELS_SIDE } from './link-preview-image'

const b = (...n: number[]) => new Uint8Array(n)
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length } return o }
const be32 = (n: number) => b((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const be16 = (n: number) => b((n >> 8) & 255, n & 255)
const le16 = (n: number) => b(n & 255, (n >> 8) & 255)
const le32 = (n: number) => b(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255)
const ascii = (s: string) => new TextEncoder().encode(s)

const png = (w: number, h: number) => cat(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), be32(13), ascii('IHDR'), be32(w), be32(h), b(8, 6, 0, 0, 0))
const gif = (w: number, h: number) => cat(ascii('GIF89a'), le16(w), le16(h), b(0, 0, 0))
const sof = (w: number, h: number, marker = 0xc0) => cat(b(0xff, marker), be16(17), b(8), be16(h), be16(w), b(3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1))
const seg = (m: number, len: number) => cat(b(0xff, m), be16(len + 2), new Uint8Array(len))
const jpeg = (...parts: Uint8Array[]) => cat(b(0xff, 0xd8), ...parts)

function riff(chunk: Uint8Array, sizeOverride?: number) {
  return cat(ascii('RIFF'), le32(sizeOverride ?? chunk.length + 4), ascii('WEBP'), chunk)
}
const chunk = (tag: string, payload: Uint8Array, declared?: number) => cat(ascii(tag), le32(declared ?? payload.length), payload)
function vp8(w: number, h: number, o: { keyframe?: boolean; start?: number[] } = {}) {
  return riff(chunk('VP8 ', cat(b(o.keyframe === false ? 1 : 0, 0, 0), b(...(o.start ?? [0x9d, 0x01, 0x2a])), le16(w), le16(h))))
}
function vp8l(w: number, h: number, sig = 0x2f) {
  const bits = (w - 1) | ((h - 1) << 14)
  return riff(chunk('VP8L', cat(b(sig), le32(bits))))
}
const vp8x = (w: number, h: number) => riff(chunk('VP8X', cat(b(0, 0, 0, 0), b((w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255), b((h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255))))

describe('sniffImage', () => {
  it('reads png, gif, jpeg and the three webp kinds', () => {
    expect(sniffImage(png(300, 200))).toEqual({ mime: 'image/png', width: 300, height: 200 })
    expect(sniffImage(gif(10, 20))).toEqual({ mime: 'image/gif', width: 10, height: 20 })
    expect(sniffImage(jpeg(seg(0xe0, 14), seg(0xdb, 65), sof(640, 480)))).toEqual({ mime: 'image/jpeg', width: 640, height: 480 })
    expect(sniffImage(vp8(321, 123))).toEqual({ mime: 'image/webp', width: 321, height: 123 })
    expect(sniffImage(vp8l(700, 400))).toEqual({ mime: 'image/webp', width: 700, height: 400 })
    expect(sniffImage(vp8x(1000, 2048))).toEqual({ mime: 'image/webp', width: 1000, height: 2048 })
  })
  it('accepts exactly the max side and drops one over', () => {
    expect(MAX_IMAGE_PIXELS_SIDE).toBe(2048)
    expect(sniffImage(png(2048, 2048))).not.toBeNull()
    for (const img of [png(2049, 10), png(10, 2049), gif(2049, 1), jpeg(sof(1, 2049)), vp8(2049, 1), vp8l(1, 2049), vp8x(2049, 1)]) expect(sniffImage(img)).toBeNull()
  })
  it('drops zero sizes', () => {
    expect(sniffImage(png(0, 5))).toBeNull()
    expect(sniffImage(gif(5, 0))).toBeNull()
    expect(sniffImage(jpeg(sof(0, 5)))).toBeNull()
    expect(sniffImage(vp8(0, 5))).toBeNull()
  })
  it('drops truncated input and empty or foreign data', () => {
    for (const img of [png(5, 5), gif(5, 5), jpeg(sof(5, 5)), vp8(5, 5), vp8l(5, 5), vp8x(5, 5)]) {
      expect(sniffImage(img.subarray(0, img.length - 6))).toBeNull()
      expect(sniffImage(img.subarray(0, 4))).toBeNull()
    }
    expect(sniffImage(new Uint8Array(0))).toBeNull()
    expect(sniffImage(ascii('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>'))).toBeNull()
    expect(sniffImage(b(0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 0, 0, 0, 0))).toBeNull()
  })
  it('png needs IHDR right after the signature', () => {
    const bad = png(5, 5).slice(); bad.set(ascii('IDAT'), 12)
    expect(sniffImage(bad)).toBeNull()
  })
})

describe('jpeg marker walk', () => {
  it('skips fill bytes, TEM and RST markers', () => {
    expect(sniffImage(jpeg(b(0xff, 0xff, 0xff), b(0xff, 0x01), b(0xff, 0xd3), seg(0xe1, 30), sof(50, 60)))).toMatchObject({ width: 50, height: 60 })
  })
  it('reads progressive and other SOF kinds, not DHT/JPG/DAC', () => {
    expect(sniffImage(jpeg(sof(5, 6, 0xc2)))).toMatchObject({ width: 5, height: 6 })
    expect(sniffImage(jpeg(seg(0xc4, 20), sof(5, 6)))).toMatchObject({ width: 5, height: 6 })
    expect(sniffImage(jpeg(seg(0xc8, 20), seg(0xcc, 5)))).toBeNull()
  })
  it('drops SOS or EOI before SOF, repeated SOI, lone trailing FF', () => {
    expect(sniffImage(jpeg(seg(0xda, 8), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(b(0xff, 0xd9), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(b(0xff, 0xd8), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(seg(0xe0, 10), b(0xff)))).toBeNull()
  })
  it('drops bad segment lengths and non-marker bytes', () => {
    expect(sniffImage(jpeg(b(0xff, 0xe0, 0, 0), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(b(0xff, 0xe0, 0, 1), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(b(0xff, 0xe0, 0xff, 0xff), new Uint8Array(10)))).toBeNull()
    expect(sniffImage(jpeg(b(0x12, 0x34), sof(5, 5)))).toBeNull()
    expect(sniffImage(jpeg(b(0xff, 0xc0, 0, 6, 8, 0, 5, 0, 5)))).toBeNull() // SOF shorter than 8
  })
  /** What sniffImage says and how many times it read from the bytes: the work, however busy the host is. */
  const counted = (img: Uint8Array) => {
    let reads = 0
    const r = sniffImage(new Proxy(img, { get(t, k) { reads++; return Reflect.get(t, k, t) } }))
    return { r, reads }
  }
  it('ends on a long run of fill bytes', () => {
    const img = jpeg(new Uint8Array(100000).fill(0xff))
    const { r, reads } = counted(img)
    expect(r).toBeNull()
    expect(reads).toBeGreaterThan(img.length) // walked to the end
    expect(reads).toBeLessThan(10 * img.length) // once, not once per byte
  })
  it('walks many short segments once', () => {
    const img = jpeg(...Array.from({ length: 5000 }, () => b(0xff, 0xe1, 0, 2)), sof(50, 60))
    const { r, reads } = counted(img)
    expect(r).toMatchObject({ width: 50, height: 60 })
    expect(reads).toBeLessThan(10 * img.length)
  })
})

describe('webp container', () => {
  it('drops a RIFF size that is too small or larger than the data', () => {
    const ok = vp8(5, 5)
    const small = ok.slice(); small.set(le32(8), 4)
    const big = ok.slice(); big.set(le32(ok.length), 4)
    expect(sniffImage(small)).toBeNull()
    expect(sniffImage(big)).toBeNull()
  })
  it('drops a chunk longer than what is left or shorter than its minimum', () => {
    expect(sniffImage(riff(chunk('VP8 ', new Uint8Array(10), 500)))).toBeNull()
    expect(sniffImage(riff(chunk('VP8 ', new Uint8Array(9))))).toBeNull()
    expect(sniffImage(riff(chunk('VP8L', new Uint8Array(4))))).toBeNull()
    expect(sniffImage(riff(chunk('VP8X', new Uint8Array(9))))).toBeNull()
  })
  it('drops non key frames, bad start codes and bad VP8L signatures', () => {
    expect(sniffImage(vp8(5, 5, { keyframe: false }))).toBeNull()
    expect(sniffImage(vp8(5, 5, { start: [1, 2, 3] }))).toBeNull()
    expect(sniffImage(vp8l(5, 5, 0x2e))).toBeNull()
  })
  it('masks vp8 sizes to 14 bits', () => {
    expect(sniffImage(vp8(0x4000 | 7, 0x8000 | 9))).toMatchObject({ width: 7, height: 9 })
  })
})

describe('toDataUrl', () => {
  it('builds a base64 data url', () => {
    expect(toDataUrl(ascii('hi'), 'image/png')).toBe('data:image/png;base64,aGk=')
  })
})
