// The view preload's element reader; it lives in electron/, and only this side has a DOM to run it.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readElement } from '../../../../electron/browser-pick-read'

// jsdom has no layout and none of these; all must exist before the reader takes them off the prototypes.
const h = vi.hoisted(() => {
  const counts = { visibility: 0, queries: 0, styles: 0 }
  const styleOf = getComputedStyle
  vi.stubGlobal('getComputedStyle', (el: Element) => { counts.styles++; return styleOf(el) })
  const hidden = (el: Element, seen = true): boolean => {
    const { display, visibility, opacity } = styleOf(el)
    return display === 'none' || (seen && visibility === 'hidden') || opacity === '0' || (!!el.parentElement && hidden(el.parentElement, false))
  }
  Element.prototype.checkVisibility = function (o) { counts.visibility++; return !hidden(this, !!o?.visibilityProperty) && styleOf(this).display !== 'contents' }
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) { return !!this.closest('[contenteditable]:not([contenteditable="false"])') },
  })
  Range.prototype.getClientRects = function () { return (this.startContainer.parentElement?.id === 'unslotted' ? [] : [{}]) as unknown as DOMRectList }
  vi.stubGlobal('CSS', { escape: (s: string) => s.replace(/[^\w-]/g, '\\$&') })
  const query = Document.prototype.querySelectorAll
  Document.prototype.querySelectorAll = function (this: Document, s: string) { counts.queries++; return query.call(this, s) } as typeof query
  return { counts }
})

const page = (html: string) => { document.body.innerHTML = html }
const $ = (s: string) => document.body.querySelector(s)!
const read = (s: string) => readElement($(s))

beforeEach(() => { Object.assign(h.counts, { visibility: 0, queries: 0, styles: 0 }) })

describe('selector', () => {
  it.each([
    ['a unique id', '<button id="save">x</button>', 'button', '#save'],
    ['a data-testid', '<button data-testid="go now">x</button>', 'button', '[data-testid="go\\ now"]'],
    ['classes up to where it is unique', '<main><button class="save primary big">x</button></main>', 'button', 'button.save.primary'],
    ['nth-of-type', '<ul><li>a</li><li class="t">b</li><li class="t">c</li></ul>', 'li:nth-of-type(3)', 'li.t:nth-of-type(3)'],
    ['an ancestor id', '<div id="nav"><b>a</b></div><div><b>b</b></div>', '#nav b', '#nav > b'],
    ['no hashed class', '<i class="css-1a2b3c Button_abc12 ok">x</i>', 'i', 'i.ok'],
    ['no generated or repeated id', '<p id="r-12345">a</p><p id="d"></p><p id="d"></p>', 'p', 'p:nth-of-type(1)'],
  ])('uses %s', (_what, html, at, expected) => {
    page(html)
    const got = read(at).selector
    expect(got).toBe(expected)
    expect([...document.querySelectorAll(got)]).toEqual([$(at)])
  })

  it('gives up, and says so, rather than query without end', () => {
    const level = (depth: number): string => (depth ? `${'<i></i>'.repeat(3)}<div>${level(depth - 1)}</div><div></div>` : '<b></b><b></b>')
    page(level(40).repeat(2))
    expect(read('b')).toMatchObject({ selector: '', truncated: true })
    expect(h.counts.queries).toBeLessThanOrEqual(24)
  })
})

describe('what is never collected', () => {
  const HIDDEN = [
    '<input value="secret">', '<input type="hidden" name="secret">', '<textarea>secret</textarea>',
    '<div contenteditable="true">secret</div>', '<script>"secret"</script>', '<style>.secret{}</style>',
    '<noscript>secret</noscript>', '<template>secret</template>', '<!-- secret -->', '<p style="display:none">secret</p>',
    '<p style="visibility:hidden" title="secret">secret</p>', '<p style="opacity:0"><b>secret</b></p>',
  ]
  it('says so when shown text is left out at the limit', () => {
    page(`<section><p>${'a'.repeat(500)}</p></section>`)
    expect(read('section').truncated).toBe(false)
    page(`<section><p>${'a'.repeat(500)}</p><p>more</p></section>`)
    expect(read('section')).toMatchObject({ text: 'a'.repeat(500), truncated: true })
  })
  it('does not look through a huge attribute or text node', () => {
    page(`<p class="${'a1b2c3 '.repeat(1000)}late" data-testid="${'x'.repeat(301)}">${'b'.repeat(6000)}</p>`)
    expect(read('p')).toMatchObject({ selector: 'p', truncated: true })
    page(`<img src="data:image/png;base64,${'A'.repeat(6000)}">`)
    expect(read('img').outline).toEqual(['<img src="data:">'])
    page(`<a href="https://u:p@other.test/checkout?t=${'A'.repeat(6000)}">x</a>`)
    expect(read('a').outline).toEqual(['<a href="https://other.test/checkout">'])
  })
  it('asks for styles in proportion to the nodes, however deep the boxless ones nest', () => {
    page(`<section>${'<i style="display:contents">'.repeat(100)}shown${'</i>'.repeat(100)}</section>`)
    expect(read('section').text).toBe('shown')
    expect(h.counts.styles).toBeLessThan(100 * 10)
  })
  it('leaves out text that gets no box, and what a closed <details> holds', () => {
    page('<section>shown<details>secret<summary>more</summary></details><div id="unslotted">secret</div></section>')
    expect(read('section').text).toBe('shown more')
    page('<section><details open>shown</details></section>')
    expect(read('section').text).toBe('shown')
  })
  it('parts the words of blocks, not those of inline elements', () => {
    page('<section><h1>Ti<b>tle</b></h1><p>Body</p></section>')
    expect(read('section').text).toBe('Title Body')
    page('<p>First<br>Last</p>')
    expect(read('p').text).toBe('First Last')
    page(`<section><p>a</p>${'<p></p>'.repeat(600)}<p>b</p></section>`)
    expect(read('section').text).toBe('a b')
  })
  it('reads through display: contents, unless what is around it is hidden', () => {
    page('<section><div style="display:contents">shown</div></section>')
    expect(read('section').text).toBe('shown')
    expect(read('div').text).toBe('shown')
    page('<section style="opacity:0"><div style="display:contents">secret</div></section><p style="display:contents;visibility:hidden">secret</p>')
    for (const at of ['section', 'div', 'p']) expect(JSON.stringify(read(at))).not.toContain('secret')
    page('<section>shown<details><i style="display:contents">secret</i></details></section>')
    expect(read('section').text).toBe('shown')
    page('<section style="visibility:hidden"><div style="display:contents;visibility:visible">shown</div></section>')
    expect(read('section').text).toBe('shown')
  })
  it.each(HIDDEN)('leaves out %s', (html) => {
    page(`<section>shown${html}</section>`)
    const got = read('section')
    expect(got.text).toBe('shown')
    expect(JSON.stringify(got)).not.toContain('secret')
  })

  it.each([
    ['a textarea itself', '<textarea name="t">secret</textarea>', 'textarea'],
    ['inside an editable region', '<div contenteditable="true"><b title="t" class="c">secret</b></div>', 'b'],
  ])('has no text for %s', (_what, html, at) => {
    page(html)
    const got = read(at)
    expect(got.text).toBe('')
    expect(JSON.stringify(got)).not.toContain('secret')
  })

  it('keeps only tags in an editable region', () => {
    page('<div contenteditable="true"><b class="c">x</b></div>')
    expect(read('div').outline).toEqual(['<div>', '  <b>'])
  })

  it('keeps listed attributes, and only the safe part of an address', () => {
    page(`<div onclick="x()" style="color:red" data-token="t" role="nav">
      <a href="/a?t=1#x">1</a><a href="https://u:p@other.test/b?t=1">2</a><a href="mailto:a@b.c">3</a>
      <img src="data:image/png;base64,AAAA" alt="logo"></div>`)
    expect(read('div').outline).toEqual([
      '<div role="nav">', '  <a href="/a">', '  <a href="https://other.test/b">', '  <a href="mailto:">', '  <img alt="logo" src="data:">',
    ])
  })
})

describe('the result', () => {
  it('names the element, with its text and two levels below', () => {
    page('<button class="save" type="submit" title="Save it">\n  Sa<i><u><s>ve</s></u></i>\n</button>')
    expect(read('button')).toMatchObject({
      tag: 'button', name: 'Save it', text: 'Save', width: 0, height: 0, truncated: false,
      outline: ['<button class="save" type="submit" title="Save it">', '  <i>', '    <u>'],
    })
  })

  it('is not fooled by fields and images that shadow DOM properties', () => {
    page(`<img name="querySelectorAll"><img name="documentElement"><form id="f" title="T">ok
      <input name="id"><input name="localName"><input name="getAttribute"><input name="childNodes"><input name="firstChild"></form>`)
    // What a browser does for a form's fields, and jsdom does not (its own selector engine reads the other two).
    for (const name of ['getAttribute', 'childNodes', 'firstChild']) Object.defineProperty($('form'), name, { value: $(`[name=${name}]`) })
    expect(() => read('form')).not.toThrow()
    expect(read('form')).toMatchObject({ tag: 'form', selector: '#f', name: 'T', text: 'ok' })
  })

  it('stops walking a huge page', () => {
    page('<i></i>'.repeat(3000))
    expect(readElement(document.body)).toMatchObject({ tag: 'body', truncated: true })
    expect(h.counts.visibility).toBeLessThanOrEqual(2000)
  })

  it('stops at the text, line and outline limits', () => {
    page(`<div aria-label="${'n'.repeat(200)}">${`<p title="${'t'.repeat(200)}">${'word '.repeat(9)}</p>`.repeat(40)}</div>`)
    const got = read('div')
    expect([got.name.length, got.text.length, got.outline.length, got.outline[1].length]).toEqual([120, 500, 30, 160])
    expect(got.truncated).toBe(true)
  })
})
