import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'

const send = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { send } }))

const listeners = new Map<string, (e: unknown) => void>()

beforeAll(async () => {
  vi.stubGlobal('document', { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn) })
  await import('./browser-view-preload')
})
beforeEach(() => send.mockClear())
afterAll(() => vi.unstubAllGlobals())

const HREF = 'https://a.example/x'

// Only a fake event can claim isTrusted: whatever a test (or a page) dispatches is untrusted.
function fire(type: 'click' | 'auxclick', props: Record<string, unknown> = {}, link: { href: string; target?: string } = { href: HREF }) {
  const preventDefault = vi.fn()
  listeners.get(type)!({
    type,
    isTrusted: true, button: type === 'click' ? 0 : 1, shiftKey: false, metaKey: false,
    target: { closest: () => ({ target: '', ...link }) },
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

  it('ignores a javascript: link', () => {
    expect(fire('click', {}, { href: 'javascript:void 0', target: '_blank' })).toEqual(ignored)
  })
})
