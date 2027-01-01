import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'

const send = vi.hoisted(() => vi.fn())
const h = vi.hoisted(() => ({
  on: new Map<string, (...args: unknown[]) => void>(),
  order: [] as string[],
  picker: { start: vi.fn(), stop: vi.fn() },
  picked: (_id: number, _picked: unknown): void => {},
}))
vi.mock('electron', () => ({ ipcRenderer: { send, on: (channel: string, fn: (...args: unknown[]) => void) => h.on.set(channel, fn) } }))
// Its behaviour is tested in spa/, which has a DOM.
vi.mock('./browser-pick-overlay', () => ({
  installPicker: (report: typeof h.picked) => {
    h.order.push('picker')
    h.picked = report
    return h.picker
  },
}))

class Anchor {
  target = ''
  constructor(props: { href: string; target?: string }) { Object.assign(this, props) }
}
let baseTarget = ''
const listeners = new Map<string, (e: unknown) => void>()

beforeAll(async () => {
  vi.stubGlobal('HTMLAnchorElement', Anchor)
  vi.stubGlobal('document', {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      h.order.push(type)
      listeners.set(type, fn)
    },
    querySelector: () => (baseTarget ? { target: baseTarget } : null),
  })
  await import('./browser-view-preload')
})
beforeEach(() => { send.mockClear(); baseTarget = '' })
afterAll(() => vi.unstubAllGlobals())

const HREF = 'https://a.example/x'

// Only a fake event can claim isTrusted: whatever a test (or a page) dispatches is untrusted.
function fire(type: 'click' | 'auxclick', props: Record<string, unknown> = {}, link: { href: string; target?: string } = { href: HREF }) {
  const preventDefault = vi.fn()
  listeners.get(type)!({
    type,
    isTrusted: true, button: type === 'click' ? 0 : 1, shiftKey: false, metaKey: false,
    // The first entry is what sits inside the link, the rest its ancestors out of any shadow root.
    composedPath: () => [{}, new Anchor(link), {}],
    preventDefault,
    ...props,
  })
  return { sent: send.mock.calls.map((c) => c[1]), prevented: preventDefault.mock.calls.length > 0, channel: send.mock.calls[0]?.[0] }
}

const sent = (shiftKey: boolean, targetBlank = false) => ({
  sent: [{ url: HREF, shiftKey, targetBlank }], prevented: true, channel: 'browser-view:link-click',
})
const ignored = { sent: [], prevented: false, channel: undefined }

describe('browser view preload', () => {
  it.each([
    ['a _blank click', 'click', {}, '_blank', sent(false, true)],
    ['a Shift click', 'click', { shiftKey: true }, '', sent(true)],
    ['a Cmd click', 'click', { metaKey: true }, '', sent(false)],
    ['a middle click', 'auxclick', {}, '', sent(false)],
    ['a plain click', 'click', {}, '', ignored],
    ['a right click', 'auxclick', { button: 2 }, '_blank', ignored],
  ] as const)('%s', (_name, type, props, target, expected) => {
    expect(fire(type, props, { href: HREF, target })).toEqual(expected)
  })

  it.each([
    ['a _blank click', 'click', {}],
    ['a Shift click', 'click', { shiftKey: true }],
    ['a Cmd click', 'click', { metaKey: true }],
    ['a middle click', 'auxclick', {}],
  ] as const)('leaves a forged %s to the browser', (_name, type, props) => {
    expect(fire(type, { ...props, isTrusted: false }, { href: HREF, target: '_blank' })).toEqual(ignored)
  })

  // A shadow host is the only target the document sees, hence composedPath; no link on it means nothing to do.
  it('ignores a click outside any link', () => {
    expect(fire('click', { metaKey: true, composedPath: () => [{}, {}] })).toEqual(ignored)
  })

  it('reads the target the way HTML does: any case, and <base target> when the link has none', () => {
    expect(fire('click', {}, { href: HREF, target: '_BLANK' })).toEqual(sent(false, true))
    send.mockClear()
    baseTarget = '_blank'
    expect(fire('click')).toEqual(sent(false, true))
    send.mockClear()
    expect(fire('click', {}, { href: HREF, target: '_self' })).toEqual(ignored)
  })

  it('ignores a javascript: link', () => {
    expect(fire('click', {}, { href: 'javascript:void 0', target: '_blank' })).toEqual(ignored)
  })
})


describe('picking', () => {
  // Registered first, its listeners see a click before the link ones.
  it('installs the picker before the link listeners', () => {
    expect(h.order).toEqual(['picker', 'click', 'auxclick'])
  })

  it('starts and stops the picker as main says', () => {
    h.on.get('browser-view:pick-start')!({}, 5)
    h.on.get('browser-view:pick-stop')!({})
    expect(h.picker.start.mock.calls).toEqual([[5]])
    expect(h.picker.stop).toHaveBeenCalled()
  })

  it('sends the answer with the id of its pick', () => {
    h.picked(5, null)
    expect(send.mock.calls).toEqual([['browser-view:picked', { id: 5, picked: null }]])
  })
})
