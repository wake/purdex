// electron/link-preview-meta.ts — pulls title / description / siteName out of the HTML of a page for a link preview.
// The input is controlled by the other side (up to 1 MB) and this runs in the Electron main process, so everything here
// is a single linear scan with indexOf and a small character state machine: no regex that can backtrack, no regex for
// attributes. The result is plain text only (entities decoded, control and bidi characters replaced, whitespace folded,
// each field cut by code point); the caller shows it as text, never as HTML. Nothing is logged.
/** What goes back to the renderer; `image` / `favicon` are data URLs made by the service, never remote addresses. */
export interface LinkPreview { title?: string; description?: string; siteName?: string; image?: string; favicon?: string }
/** What the HTML says; `imageUrl` / `iconUrl` are raw (maybe relative) URLs the service still has to resolve and judge. */
export interface ExtractedPreview { title?: string; description?: string; siteName?: string; imageUrl?: string; iconUrl?: string }

export const MAX_TITLE = 200
export const MAX_DESCRIPTION = 300
export const MAX_SITE_NAME = 100
export const MAX_IMAGE_URL = 2048
const NO_HEAD_END_LIMIT = 256 * 1024

/** Lower-cases A-Z only, so the length (and every index) is the same as the original. */
function asciiLower(s: string): string {
  let out = ''
  let from = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 65 && c <= 90) { out += s.slice(from, i) + String.fromCharCode(c + 32); from = i + 1 }
  }
  return from === 0 ? s : out + s.slice(from)
}

/** Removes every `open … close` span (case-insensitive); an unclosed one drops the rest. `skipTag` also eats up to the next `>`. */
function strip(s: string, open: string, close: string, skipTag: boolean): string {
  const lower = asciiLower(s)
  const parts: string[] = []
  let pos = 0
  for (;;) {
    const a = lower.indexOf(open, pos)
    if (a < 0) { parts.push(s.slice(pos)); break }
    parts.push(s.slice(pos, a))
    const b = lower.indexOf(close, a + open.length)
    if (b < 0) break
    pos = b + close.length
    if (skipTag) { const gt = lower.indexOf('>', pos); if (gt < 0) break; pos = gt + 1 }
  }
  return parts.join('')
}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'

/** Reads the attributes of a tag starting at `i` (just after the tag name). Returns lower-cased names, first one wins. */
function parseAttrs(s: string, i: number): { attrs: Map<string, string>; end: number } {
  const attrs = new Map<string, string>()
  const n = s.length
  while (i < n) {
    while (i < n && (isSpace(s[i]) || s[i] === '/')) i++
    if (i >= n) break
    if (s[i] === '>') return { attrs, end: i + 1 }
    let j = i
    while (j < n && !isSpace(s[j]) && s[j] !== '=' && s[j] !== '>' && s[j] !== '/') j++
    const name = asciiLower(s.slice(i, j))
    i = j
    while (i < n && isSpace(s[i])) i++
    let value = ''
    if (s[i] === '=') {
      i++
      while (i < n && isSpace(s[i])) i++
      const q = s[i]
      if (q === '"' || q === "'") {
        const e = s.indexOf(q, i + 1)
        if (e < 0) return { attrs, end: n }
        value = s.slice(i + 1, e)
        i = e + 1
      } else {
        let k = i
        while (k < n && !isSpace(s[k]) && s[k] !== '>') k++
        value = s.slice(i, k)
        i = k
      }
    }
    if (name && !attrs.has(name)) attrs.set(name, value)
  }
  return { attrs, end: n }
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

function decodeEntities(s: string): string {
  let out = ''
  let pos = 0
  for (;;) {
    const a = s.indexOf('&', pos)
    if (a < 0) return out + s.slice(pos)
    out += s.slice(pos, a)
    let semi = -1
    for (let k = a + 1; k < s.length && k <= a + 10; k++) if (s[k] === ';') { semi = k; break }
    let rep: string | undefined
    if (semi > 0) {
      const body = s.slice(a + 1, semi)
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X'
        const digits = body.slice(hex ? 2 : 1)
        if (hex ? /^[0-9a-fA-F]+$/.test(digits) : /^[0-9]+$/.test(digits)) {
          const cp = parseInt(digits, hex ? 16 : 10)
          rep = cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp)
        }
      } else {
        rep = NAMED[body.toLowerCase()]
      }
    }
    if (rep === undefined) { out += '&'; pos = a + 1 } else { out += rep; pos = semi + 1 }
  }
}

// Control characters and line / paragraph separators become a space (they separate words). Format characters (bidi,
// zero-width, BOM, soft hyphen, tags) and every other default-ignorable code point (variation selectors, grapheme
// joiner, Hangul fillers) draw nothing and are removed, so what a title shows is exactly what it is.
const SPACE_LIKE = /[\p{Cc}\p{Zl}\p{Zp}]/gu
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu  // Cs: a lone surrogate, e.g. where RAW_FIELD_LIMIT cut a pair

// A field keeps at most 300 code points, so a value of up to 1 MB is cut before any work on it. 8 KB covers 300 code
// points written as entities (`&#x1F600;` is 10 characters) with room to spare; a value padded past that with
// whitespace or invisible characters loses its tail, which only the page's own author can cause.
const RAW_FIELD_LIMIT = 8 * 1024

function clean(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined
  let t = decodeEntities(raw.slice(0, RAW_FIELD_LIMIT)).replace(SPACE_LIKE, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim()
  if (t.length > max) t = Array.from(t).slice(0, max).join('')
  return t === '' ? undefined : t
}

function urlField(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const t = decodeEntities(raw.slice(0, RAW_FIELD_LIMIT)).trim()
  return t === '' || t.length > MAX_IMAGE_URL || /^data:/i.test(t) ? undefined : t
}

const SKIP_ICON_TYPES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'])

export function extractPreview(html: string): ExtractedPreview {
  // Comments, scripts and styles go first, so a `</head` inside one of them does not end the head. With no `</head`,
  // the limit is the first 256 KB of the raw HTML, not of what is left after stripping.
  const skip = (t: string) => strip(strip(strip(t, '<!--', '-->', false), '<script', '</script', true), '<style', '</style', true)
  let s = skip(html.length > NO_HEAD_END_LIMIT * 4 ? html.slice(0, NO_HEAD_END_LIMIT * 4) : html)
  const headEnd = asciiLower(s).indexOf('</head')
  s = headEnd >= 0 ? s.slice(0, headEnd) : skip(html.slice(0, NO_HEAD_END_LIMIT))
  const lower = asciiLower(s)

  const found: Record<string, string> = {}
  const keep = (k: string, v: string | undefined) => { if (v !== undefined && !(k in found)) found[k] = v }
  let titleGone = false
  let icon: string | undefined
  let pos = 0
  for (;;) {
    const lt = s.indexOf('<', pos)
    if (lt < 0) break
    pos = lt + 1
    const next = s[lt + 5]
    if (lower.startsWith('<meta', lt) && (next === undefined || isSpace(next) || next === '/' || next === '>')) {
      const { attrs, end } = parseAttrs(s, lt + 5)
      pos = end
      const key = asciiLower((attrs.get('property') ?? attrs.get('name') ?? '').trim())
      const content = attrs.get('content')
      if (content !== undefined && (key === 'og:title' || key === 'og:description' || key === 'description' || key === 'og:site_name'
        || key === 'og:image' || key === 'og:image:url' || key === 'twitter:image')) keep(key, content)
    } else if (icon === undefined && lower.startsWith('<link', lt) && (next === undefined || isSpace(next) || next === '/' || next === '>')) {
      const { attrs, end } = parseAttrs(s, lt + 5)
      pos = end
      const rels = asciiLower(attrs.get('rel') ?? '').split(/\s+/)
      const href = attrs.get('href')
      if ((rels.includes('icon') || rels.includes('apple-touch-icon')) && href !== undefined
        && !SKIP_ICON_TYPES.has(asciiLower((attrs.get('type') ?? '').trim()))) icon = urlField(href)
    } else if (!titleGone && lower.startsWith('<title', lt) && (s[lt + 6] === undefined || isSpace(s[lt + 6]) || s[lt + 6] === '>' || s[lt + 6] === '/')) {
      const gt = s.indexOf('>', lt + 6)
      const close = gt < 0 ? -1 : lower.indexOf('</title', gt + 1)
      if (close < 0) { titleGone = true; continue }
      keep('title', s.slice(gt + 1, close))
      titleGone = true
      pos = close
    }
  }

  const out: ExtractedPreview = {}
  const title = clean(found['og:title'], MAX_TITLE) ?? clean(found['title'], MAX_TITLE)
  const description = clean(found['og:description'], MAX_DESCRIPTION) ?? clean(found['description'], MAX_DESCRIPTION)
  const siteName = clean(found['og:site_name'], MAX_SITE_NAME)
  if (title) out.title = title
  if (description) out.description = description
  if (siteName) out.siteName = siteName
  const imageUrl = urlField(found['og:image']) ?? urlField(found['og:image:url']) ?? urlField(found['twitter:image'])
  if (imageUrl) out.imageUrl = imageUrl
  if (icon) out.iconUrl = icon
  return out
}
