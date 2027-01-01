// Reads one element, in the page's isolated world. Only for the view preload: a module the other preload also loads would
// become a file of its own, which a sandboxed preload cannot load.
import { PICK_LIMITS, cut, type PickedElement } from './browser-pick-result'

const MAX_NODES = 2000
const MAX_DEPTH = 12
const MAX_SIBLINGS = 200
const MAX_QUERIES = 24
/** What is looked at of one text node or attribute. */
const MAX_CHARS = 5000
const ATTRS = ['id', 'class', 'name', 'type', 'role', 'data-testid', 'aria-label', 'alt', 'title', 'placeholder', 'for', 'href', 'src']
const NAMES = ['aria-label', 'alt', 'title', 'placeholder']
const SKIPPED = new Set(['script', 'style', 'noscript', 'template'])

// Taken once, off the prototypes: a form field or a named image shadows the property of the same name on its owner.
function getter<T>(proto: object, key: string): (of: object) => T {
  const get = Object.getOwnPropertyDescriptor(proto, key)!.get!
  return (of) => get.call(of) as T
}
const nodeType = getter<number>(Node.prototype, 'nodeType')
const firstChild = getter<Node | null>(Node.prototype, 'firstChild')
const nextSibling = getter<Node | null>(Node.prototype, 'nextSibling')
const parentElement = getter<Element | null>(Node.prototype, 'parentElement')
const baseURI = getter<string>(Node.prototype, 'baseURI')
const documentURL = getter<string>(Document.prototype, 'URL')
const localName = getter<string>(Element.prototype, 'localName')
const namespaceURI = getter<string | null>(Element.prototype, 'namespaceURI')
const previousElement = getter<Element | null>(Element.prototype, 'previousElementSibling')
const nextElement = getter<Element | null>(Element.prototype, 'nextElementSibling')
const textData = getter<string>(CharacterData.prototype, 'data')
const isContentEditable = getter<boolean>(HTMLElement.prototype, 'isContentEditable')
const { getAttribute, getBoundingClientRect, checkVisibility } = Element.prototype
const { querySelectorAll, createRange } = Document.prototype
const { setStart, setEnd, getClientRects } = Range.prototype

const attr = (el: Element, name: string): string => getAttribute.call(el, name) ?? ''
const editable = (el: Element): boolean => el instanceof HTMLElement && isContentEditable(el)
const closedDetails = (el: Element): boolean => localName(el) === 'details' && getAttribute.call(el, 'open') === null
const boxless = (el: Element): boolean => getComputedStyle(el).display === 'contents'
const boxShown = (el: Element): boolean => checkVisibility.call(el, { opacityProperty: true })
/** Whether the nearest box around `el` is shown, apart from its `visibility`: an element can set its own. */
const aroundShown = (el: Element): boolean => {
  for (let at = parentElement(el); at && !closedDetails(at); at = parentElement(at)) if (!boxless(at)) return boxShown(at)
  return false
}
/** checkVisibility says no to every `display: contents`, which has no box but shows what is in it. */
export const visible = (el: Element, around = () => aroundShown(el)): boolean =>
  checkVisibility.call(el, { opacityProperty: true, visibilityProperty: true }) ||
  (boxless(el) && getComputedStyle(el).visibility === 'visible' && around())
/** A closed <details> still gives its text a box; text a shadow root has no slot for gets none. Blank text goes through: it parts words. */
const shownText = (text: Node, data: string, parent: Element): boolean => {
  if (closedDetails(parent)) return false
  if (!data.trim()) return true
  const range = createRange.call(document)
  setStart.call(range, text, 0)
  setEnd.call(range, text, data.length)
  return getClientRects.call(range).length > 0
}
const oneLine = (s: string): string => s.replace(/\s+/g, ' ')

/** Not a build tool's hash or counter, which changes under the reader. */
const usable = (token: string): boolean =>
  /^[A-Za-z][\w-]{0,39}$/.test(token) && !/\d{3}/.test(token) &&
  !token.split(/[-_]/).some((part) => part.length >= 5 && /[A-Za-z]/.test(part) && /\d/.test(part))

const idSelector = (el: Element): string => (usable(attr(el, 'id')) ? `#${CSS.escape(attr(el, 'id'))}` : '')

/** Position among same-tag siblings: 0 when it is the only one, null when there are too many to count. */
function nthOfType(el: Element): number | null {
  const same = (other: Element) => localName(other) === localName(el) && namespaceURI(other) === namespaceURI(el)
  let before = 0
  let seen = 0
  for (let n = previousElement(el); n; n = previousElement(n)) {
    if (++seen > MAX_SIBLINGS) return null
    if (same(n)) before++
  }
  if (before) return before + 1
  seen = 0
  for (let n = nextElement(el); n && ++seen <= MAX_SIBLINGS; n = nextElement(n)) if (same(n)) return 1
  return 0
}

/** Empty when none was found within the limits. */
function selectorOf(el: Element): string {
  let queries = MAX_QUERIES
  const only = (selector: string, target: Element): boolean => {
    if (queries-- <= 0) return false
    const found = querySelectorAll.call(document, selector)
    return found.length === 1 && found[0] === target
  }
  const testId = attr(el, 'data-testid')
  for (const own of [idSelector(el), testId && testId.length <= PICK_LIMITS.selector && `[data-testid="${CSS.escape(testId)}"]`]) {
    if (own && only(own, el)) return own
  }
  let path = ''
  for (let node: Element | null = el, depth = 0; node && depth < MAX_DEPTH; node = parentElement(node), depth++) {
    const anchor = depth ? idSelector(node) : ''
    if (anchor && only(anchor, node)) return only(`${anchor} > ${path}`, el) ? `${anchor} > ${path}` : ''
    const names = attr(node, 'class')
    const classes = names.slice(0, MAX_CHARS).split(/\s+/)
    if (names.length > MAX_CHARS) classes.pop() // half a name
    let part = CSS.escape(localName(node)) + classes.filter(usable).slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('')
    const joined = () => (path ? `${part} > ${path}` : part)
    if (only(joined(), el)) return joined()
    const nth = nthOfType(node)
    if (nth === null) return ''
    if (nth) {
      part += `:nth-of-type(${nth})`
      if (only(joined(), el)) return joined()
    }
    path = joined()
  }
  return ''
}

/** http(s) without credentials, query or fragment, just the path on the page's own site; else only the scheme. */
function safeAddress(value: string): string {
  const [bare] = value.slice(0, MAX_CHARS).split(/[?#]/, 1)
  // An inlined file, not worth parsing.
  if (bare.length === MAX_CHARS) return /^[a-z][a-z\d+.-]{0,30}:/i.exec(bare)?.[0].toLowerCase() ?? ''
  try {
    const url = new URL(bare, baseURI(document))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol
    return url.origin === new URL(documentURL(document)).origin ? url.pathname : url.origin + url.pathname
  } catch {
    return ''
  }
}

function outlineLine(el: Element, depth: number, tagOnly: boolean): string {
  let line = `${'  '.repeat(depth)}<${localName(el)}`
  for (const name of tagOnly ? [] : ATTRS) {
    const raw = attr(el, name)
    const value = raw && (name === 'href' || name === 'src' ? safeAddress(raw) : raw)
    if (value) line += ` ${name}="${oneLine(value.slice(0, PICK_LIMITS.outlineLine))}"`
  }
  return `${line}>`
}

/** Runs in the page's isolated world. Never reads a property the page can clobber. */
export function readElement(el: Element): PickedElement {
  // What the user typed: the element in an editable region keeps its tags and gives no text.
  let typed = false
  for (let node: Element | null = el; node; node = parentElement(node)) typed ||= editable(node)

  let nodes = MAX_NODES - 1
  let text = ''
  const outline: string[] = []
  let truncated = false
  let named = false
  const within = (s: string, max: number): string => {
    if (s.length <= max) return s
    truncated = true
    return cut(s, max)
  }
  // `around` is handed down, so that nested boxless elements do not each walk up again.
  const walk = (node: Element, depth: number, around: () => boolean): void => {
    const shown = visible(node, around)
    let inside: boolean | undefined
    const aroundChild = () => (inside ??= !closedDetails(node) && (boxless(node) ? around() : boxShown(node)))
    if (!depth) named = shown
    if (shown && depth <= 2) {
      if (outline.length < PICK_LIMITS.outlineLines) outline.push(within(outlineLine(node, depth, typed), PICK_LIMITS.outlineLine))
      else truncated = true
    }
    const silent = typed || !shown || localName(node) === 'textarea'
    for (let child = firstChild(node); child; child = nextSibling(child)) {
      if (nodes-- <= 0) {
        truncated = true
        return
      }
      const full = text.length > PICK_LIMITS.text
      if (nodeType(child) === Node.TEXT_NODE) {
        if (silent) continue
        const all = textData(child)
        const data = all.slice(0, MAX_CHARS)
        if (!shownText(child, data, node)) continue
        if (all.length > MAX_CHARS || (full && data.trim())) truncated = true
        if (!full) text = oneLine(text + data).trimStart()
      } else if (nodeType(child) === Node.ELEMENT_NODE) {
        const inner = child as Element
        if (SKIPPED.has(localName(inner)) || attr(inner, 'type').toLowerCase() === 'hidden' || (!typed && editable(inner))) continue
        // Below the outline only text is left to find.
        if (depth >= 2 && (typed || truncated && full)) continue
        // Blocks are apart on the page with or without white space between their tags.
        const block = localName(inner) === 'br' || !/^(inline|contents)/.test(getComputedStyle(inner).display)
        const part = () => { if (block && text && !text.endsWith(' ')) text += ' ' }
        part()
        walk(inner, depth + 1, aroundChild)
        part()
      }
    }
  }
  walk(el, 0, () => aroundShown(el))

  const selector = selectorOf(el)
  if (!selector || selector.length > PICK_LIMITS.selector) truncated = true
  const name = named ? NAMES.map((n) => attr(el, n).trim()).find(Boolean) ?? '' : ''
  const { width, height } = getBoundingClientRect.call(el)
  return {
    tag: within(localName(el), PICK_LIMITS.tag),
    selector: selector.length > PICK_LIMITS.selector ? '' : selector,
    name: within(name, PICK_LIMITS.name),
    text: within(text.trimEnd(), PICK_LIMITS.text),
    width: Math.round(width),
    height: Math.round(height),
    outline,
    truncated,
  }
}
