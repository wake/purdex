import { describe, it, expect } from 'vitest'
import { extractPreview, MAX_TITLE, MAX_DESCRIPTION, MAX_SITE_NAME } from './link-preview-meta'

// control, format (bidi, zero-width, BOM, soft hyphen, tags), line / paragraph separators, every default-ignorable
const BAD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u
const page = (head: string) => `<html><head>${head}</head><body></body></html>`

describe('extractPreview fields', () => {
  it('prefers og over <title> / name=description', () => {
    const r = extractPreview(page(`<title>T</title><meta name="description" content="D"><meta property="og:title" content="OT"><meta property="og:description" content="OD"><meta property="og:site_name" content="S">`))
    expect(r).toEqual({ title: 'OT', description: 'OD', siteName: 'S' })
  })
  it('falls back to <title> and name=description', () => {
    expect(extractPreview(page(`<title> Hello \n world </title><meta name="description" content="D">`))).toEqual({ title: 'Hello world', description: 'D' })
  })
  it('handles single quotes, unquoted, reversed order, upper case', () => {
    expect(extractPreview(page(`<meta content='A' property='og:title'>`)).title).toBe('A')
    expect(extractPreview(page(`<meta property=og:title content=B>`)).title).toBe('B')
    expect(extractPreview(page(`<META CONTENT="C" PROPERTY="OG:TITLE"/>`)).title).toBe('C')
    expect(extractPreview(page(`<TITLE>U</TITLE>`)).title).toBe('U')
  })
  it('takes the first of a repeated key and omits empty fields', () => {
    expect(extractPreview(page(`<meta property="og:title" content="1"><meta property="og:title" content="2"><meta property="og:site_name" content="  ">`))).toEqual({ title: '1' })
    expect(extractPreview('')).toEqual({})
  })
  it('decodes entities, keeps unknown ones', () => {
    const r = extractPreview(page(`<meta property="og:title" content="a &amp; b &LT;c&gt; &quot;d&quot; &#39;e&#39; &apos;f&apos; &#x41;&#66; &foo; &amp">`))
    expect(r.title).toBe(`a & b <c> "d" 'e' 'f' AB &foo; &amp`)
    expect(extractPreview(page(`<meta property="og:title" content="x&nbsp;y">`)).title).toBe('x y')
  })
  it('turns out-of-range and surrogate numeric entities into U+FFFD', () => {
    expect(extractPreview(page(`<meta property="og:title" content="&#x110000;&#xD800;">`)).title).toBe('\uFFFD\uFFFD')
  })
  it('does not parse values as HTML', () => {
    const r = extractPreview(page(`<meta property="og:title" content="<b>x</b>">`))
    expect(typeof r.title).toBe('string')
    expect(r.title).toBe('<b>x</b>')
  })
})

describe('truncation', () => {
  const m = (k: string, v: string) => page(`<meta property="${k}" content="${v}">`)
  it('cuts by code point', () => {
    expect(Array.from(extractPreview(m('og:title', 'a'.repeat(300))).title!).length).toBe(MAX_TITLE)
    expect(Array.from(extractPreview(m('og:description', 'a'.repeat(400))).description!).length).toBe(MAX_DESCRIPTION)
    expect(Array.from(extractPreview(m('og:site_name', 'a'.repeat(400))).siteName!).length).toBe(MAX_SITE_NAME)
  })
  it('does not split an emoji', () => {
    const t = extractPreview(m('og:title', 'a'.repeat(199) + '😀')).title!
    expect(Array.from(t).length).toBe(200)
    expect(t.endsWith('😀')).toBe(true)
    const t2 = extractPreview(m('og:title', 'a'.repeat(199) + '😀😀')).title!
    expect(Array.from(t2).length).toBe(200)
    expect(t2.endsWith('😀')).toBe(true)
  })
})

describe('scope', () => {
  it('ignores meta after </head>', () => {
    expect(extractPreview(`<head></HEAD><meta property="og:title" content="x">`)).toEqual({})
  })
  it('ignores fake meta inside script, style, comments', () => {
    const fake = `<meta property="og:title" content="fake">`
    expect(extractPreview(page(`<script>var a='${fake}'</script>`))).toEqual({})
    expect(extractPreview(page(`<STYLE>${fake}</STYLE>`))).toEqual({})
    expect(extractPreview(page(`<!-- ${fake} -->`))).toEqual({})
    expect(extractPreview(page(`<script>${fake}`))).toEqual({})
    expect(extractPreview(page(`<script>x</script>${fake.replace('fake', 'real')}`)).title).toBe('real')
  })
  it('a </head inside script, style or a comment does not end the head', () => {
    const real = `<meta property="og:title" content="T">`
    expect(extractPreview(`<head><script>var x = '</head>'</script>${real}</head>`).title).toBe('T')
    expect(extractPreview(`<head><style>/* </head> */</style>${real}</head>`).title).toBe('T')
    expect(extractPreview(`<head><!-- </head> -->${real}</head>`).title).toBe('T')
  })
  it('without </head>, only the first 256 KB of the raw HTML count, even after a long script', () => {
    const late = `<meta property="og:title" content="late">`
    expect(extractPreview(`<html><head><script>${'x'.repeat(300 * 1024)}</script>${late}`)).toEqual({})
    expect(extractPreview(`<html><head><script>x</script>${late}`).title).toBe('late')
  })
  it('a value is cut at 8 KB before cleaning, and a pair split by the cut leaves no lone surrogate', () => {
    const long = ' '.repeat(8 * 1024 - 1) + '\u{1F600}tail'
    expect(extractPreview(page(`<meta property="og:title" content="${long}">`))).toEqual({})
    expect(extractPreview(page(`<meta property="og:title" content="${'a'.repeat(10_000)}">`)).title).toBe('a'.repeat(200))
  })
  it('title without end is no title', () => {
    expect(extractPreview(`<head><title>abc`)).toEqual({})
  })
})

describe('control characters', () => {
  it('removes raw and entity-encoded ones', () => {
    const raw = 'a\u0000b\u001bc\u202Ed'
    const r1 = extractPreview(page(`<meta property="og:title" content="${raw}"><meta name="description" content="x&#0;y&#27;z&#x202E;w&#x85;">`))
    expect(r1.title).toBe('a b cd')
    expect(r1.description).toBe('x y zw')
    expect(BAD.test(r1.title!)).toBe(false)
    expect(BAD.test(r1.description!)).toBe(false)
    expect(BAD.test(extractPreview(page(`<title>a\u2028b\u2066c\u061cd</title>`)).title!)).toBe(false)
  })
  it('removes invisible format characters, raw and entity-encoded', () => {
    const raw = 'pay\u200bpa\u200cl\u200d.\u2060c\ufeffo\u00adm\u3164\u034f\u180b\ufe0f\u{e0041}'
    const r = extractPreview(page(`<meta property="og:title" content="${raw}"><meta name="description" content="p&#x200B;a&#xFEFF;y&#x2060;p&#xAD;a&#x3164;l&#x34F;.&#x180B;c&#xFE0F;o">`))
    // removed, not turned into spaces: what is shown is then exactly what the text is
    expect(r.title).toBe('paypal.com')
    expect(r.description).toBe('paypal.co')
    expect(BAD.test(r.title!)).toBe(false)
  })
})

describe('pathological input stays linear', () => {
  // Counts the characters the string calls go over instead of timing them: how long it takes depends on how busy the host is.
  function charsScanned(run: () => void): number {
    const proto = String.prototype
    const { indexOf, slice, charCodeAt } = proto
    let n = 0
    proto.indexOf = function (this: string, needle: string, from = 0) {
      const at = indexOf.call(this, needle, from)
      n += (at < 0 ? this.length : at + needle.length) - from
      return at
    }
    proto.slice = function (this: string, a?: number, b?: number) {
      const r = slice.call(this, a, b)
      n += r.length
      return r
    }
    proto.charCodeAt = function (this: string, i: number) { n++; return charCodeAt.call(this, i) }
    try { run() } finally { Object.assign(proto, { indexOf, slice, charCodeAt }) }
    return n
  }
  // 256 KB: within what every stage reads even with no </head>, so the bound below is on the input that is really parsed.
  const N = 256 * 1024
  const run = (unit: string) => unit.repeat(N / unit.length)
  const cases: Array<[string, string]> = [
    ['unclosed <script', '<head><script' + run('x')],
    ['unclosed <!--', '<head><!--' + run('x')],
    ['unclosed quote', '<head><meta content="' + run('x')],
    ['a run of "<"', run('<')],
    ['a long attribute value', '<head><meta property="og:title" content="' + run('x') + '">'],
    ['a run of "<meta "', run('<meta ')],
    ['a run of "<title"', run('<title')],
    ['a run of "<title "', run('<title ')], // the space makes each one a title tag, with no ">" to be found
    ['a run of "<title>"', run('<title>')], // … and here with no "</title" to be found
  ]
  for (const [name, html] of cases) {
    it(name, () => {
      let r: unknown
      const scanned = charsScanned(() => { r = extractPreview(html) })
      expect(scanned).toBeGreaterThan(0)
      expect(scanned).toBeLessThan(30 * html.length) // 15 at most today; a rescan per tag is in the thousands
      expect(typeof r).toBe('object')
    })
  }
})

describe('image and icon urls', () => {
  const m = (k: string, v: string, attr = 'property') => `<meta ${attr}="${k}" content="${v}">`
  it('og:image beats og:image:url beats twitter:image, whatever the order', () => {
    expect(extractPreview(page(m('twitter:image', 't', 'name') + m('og:image:url', 'u') + m('og:image', 'o'))).imageUrl).toBe('o')
    expect(extractPreview(page(m('twitter:image', 't', 'name') + m('og:image:url', 'u'))).imageUrl).toBe('u')
    expect(extractPreview(page(m('twitter:image', 't', 'name'))).imageUrl).toBe('t')
    expect(extractPreview(page(m('og:image', 'o', 'name'))).imageUrl).toBe('o')
    expect(extractPreview(page('<title>x</title>')).imageUrl).toBeUndefined()
  })
  it('decodes entities, trims, and keeps relative values as written', () => {
    expect(extractPreview(page(m('og:image', '  /a.png?x=1&amp;y=2 '))).imageUrl).toBe('/a.png?x=1&y=2')
    expect(extractPreview(page('<link rel="icon" href="/i.png?a=1&amp;b=2">')).iconUrl).toBe('/i.png?a=1&b=2')
  })
  it('limits length to 2048 and drops empty and data: values', () => {
    expect(extractPreview(page(m('og:image', 'a'.repeat(2048)))).imageUrl).toHaveLength(2048)
    expect(extractPreview(page(m('og:image', 'a'.repeat(2049)))).imageUrl).toBeUndefined()
    expect(extractPreview(page(m('og:image', '   '))).imageUrl).toBeUndefined()
    expect(extractPreview(page(m('og:image', 'data:image/png;base64,AAAA'))).imageUrl).toBeUndefined()
    expect(extractPreview(page(m('og:image', ' DATA:image/png;base64,AAAA'))).imageUrl).toBeUndefined()
    expect(extractPreview(page('<link rel="icon" href="data:image/png;base64,AAAA">')).iconUrl).toBeUndefined()
  })
  it.each([
    ['icon'], ['shortcut icon'], ['SHORTCUT   ICON'], ['apple-touch-icon'], ['alternate icon'],
  ])('takes <link rel="%s">', (rel) => {
    expect(extractPreview(page(`<link rel="${rel}" href="/i.png">`)).iconUrl).toBe('/i.png')
  })
  it('ignores other rels and links without href', () => {
    expect(extractPreview(page('<link rel="stylesheet" href="/s.css"><link rel="preload" href="/p.png"><link rel="icon">')).iconUrl).toBeUndefined()
    expect(extractPreview(page('<linkx rel="icon" href="/i.png">')).iconUrl).toBeUndefined()
  })
  it('skips svg and ico types and takes the first usable one', () => {
    const head = '<link rel="icon" type="image/svg+xml" href="/a.svg"><link rel="icon" type="image/x-icon" href="/b.ico"><link rel="icon" type="image/vnd.microsoft.icon" href="/c.ico"><link rel="icon" type="image/png" href="/d.png"><link rel="icon" href="/e.png">'
    expect(extractPreview(page(head)).iconUrl).toBe('/d.png')
    expect(extractPreview(page('<link rel="icon" type="image/svg+xml" href="/a.svg">')).iconUrl).toBeUndefined()
  })
  it('does not disturb the text fields', () => {
    expect(extractPreview(page('<title>T</title><link rel="icon" href="/i.png">' + m('og:image', '/o.png')))).toEqual({ title: 'T', imageUrl: '/o.png', iconUrl: '/i.png' })
  })
})
