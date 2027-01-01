// What a picked element is, and main's own check of it: the page's process can send anything.
export interface PickedElement {
  tag: string
  selector: string
  name: string
  text: string
  width: number
  height: number
  outline: string[]
  truncated: boolean
}

export const PICK_LIMITS = { tag: 40, selector: 300, name: 120, text: 500, outlineLines: 30, outlineLine: 160, page: 300 }

/** At most `max` UTF-16 units, never ending in half a surrogate pair. */
export const cut = (s: string, max: number): string =>
  s.length <= max ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[max - 1]) ? max - 1 : max)

const isPixels = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0

/** Null for anything that is not shaped like a result. Cuts to the limits; extra fields are dropped. */
export function readPicked(data: unknown): PickedElement | null {
  if (typeof data !== 'object' || data === null) return null
  const { tag, selector, name, text, width, height, outline, truncated } = data as Record<string, unknown>
  if (typeof tag !== 'string' || typeof selector !== 'string' || typeof name !== 'string' || typeof text !== 'string') return null
  if (!isPixels(width) || !isPixels(height) || !Array.isArray(outline) || typeof truncated !== 'boolean') return null
  // By index: the array can bring a `slice` or `map` of its own along, or claim billions of lines.
  const lines: string[] = []
  for (let i = 0; i < Math.min(outline.length, PICK_LIMITS.outlineLines); i++) {
    const line: unknown = outline[i]
    if (typeof line !== 'string') return null
    lines.push(line)
  }
  let cutAny = truncated || outline.length > PICK_LIMITS.outlineLines
  const within = (s: string, max: number): string => {
    if (s.length > max) cutAny = true
    return cut(s, max)
  }
  const picked = {
    tag: within(tag, PICK_LIMITS.tag),
    // Whole or not at all: half a selector points somewhere else.
    selector: within(selector, PICK_LIMITS.selector) === selector ? selector : '',
    name: within(name, PICK_LIMITS.name),
    text: within(text, PICK_LIMITS.text),
    width,
    height,
    outline: lines.map((line) => within(line, PICK_LIMITS.outlineLine)),
  }
  return { ...picked, truncated: cutAny }
}

/** origin + path, no credentials, query or fragment. Null unless http(s). */
export function pageAddress(url: string): string | null {
  try {
    const { protocol, origin, pathname } = new URL(url)
    return protocol === 'http:' || protocol === 'https:' ? cut(origin + pathname, PICK_LIMITS.page) : null
  } catch {
    return null
  }
}
