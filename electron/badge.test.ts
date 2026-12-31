// electron/badge.test.ts — the Dock badge in main (app-badge spec §3.2): the union of every window's report, and when a
// window's report is dropped.
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { attachBadgeSender, BadgeCenter, badgeCount, MAX_STRING, parseBadgeReport, submitBadgeReport, type BadgeReport } from './badge'
import { registerBadgeIpc } from './badge-ipc'

const h = vi.hoisted(() => ({
  app: { listeners: {} as Record<string, (...a: unknown[]) => void>, setBadgeCount: vi.fn() },
  ipc: {} as Record<string, (...a: unknown[]) => void>,
}))
vi.mock('electron', () => ({
  app: { on: (e: string, l: (...a: unknown[]) => void) => { h.app.listeners[e] = l }, setBadgeCount: h.app.setBadgeCount },
}))
vi.mock('./app-ipc', () => ({ appIpc: { on: (c: string, l: (...a: unknown[]) => void) => { h.ipc[c] = l } } }))

const card = (id: string, fallback: string, session?: string) => ({ id, fallback, ...(session ? { session } : {}) })
const rep = (sessions: string[], cards: BadgeReport['cards'] = []): BadgeReport => ({ sessions, cards })

describe('badgeCount — the union over windows', () => {
  it('no windows, nothing open → 0', () => {
    expect(badgeCount([])).toBe(0)
    expect(badgeCount([rep([])])).toBe(0)
  })

  it('two windows with overlapping sessions count the union', () => {
    expect(badgeCount([rep(['h:a', 'h:b']), rep(['h:b', 'h:c'])])).toBe(3)
  })

  it('a card resolved to a session counts that session (once with its unread)', () => {
    expect(badgeCount([rep(['h:a'], [card('h\0c1', 'c:h:S1', 'h:a')])])).toBe(1)
  })

  it('an unresolved card counts its fallback; two cards of one unresolved session count 1', () => {
    expect(badgeCount([rep([], [card('h\0c1', 'c:h:S1'), card('h\0c2', 'c:h:S1')])])).toBe(1)
    expect(badgeCount([rep([], [card('h\0c1', 'c:h:S1'), card('h\0c2', 'c:h:S2')])])).toBe(2)
  })

  it('one card resolved by one window and not by another counts once, as the resolved session', () => {
    const resolved = rep(['h:a'], [card('h\0c1', 'c:h:S1', 'h:a')])
    const unresolved = rep([], [card('h\0c1', 'c:h:S1')])
    expect(badgeCount([resolved, unresolved])).toBe(1)
    expect(badgeCount([unresolved, resolved])).toBe(1)
  })

  it('a card resolved only by the card entry (not in the window\'s sessions) still counts its session, not its fallback', () => {
    expect(badgeCount([rep([], [card('h\0c1', 'c:h:S1', 'h:a')]), rep(['h:a'])])).toBe(1)
  })

  it('a card is one card by id across windows: the same fallback twice counts once, unresolved in both', () => {
    expect(badgeCount([rep([], [card('h\0c1', 'c:h:S1')]), rep([], [card('h\0c1', 'c:h:S1')])])).toBe(1)
  })

  it('a session key and a fallback never collide even when they read alike', () => {
    expect(badgeCount([rep(['c:h:S1'], [card('h\0c1', 'c:h:S1')])])).toBe(2)
  })
})

describe('parseBadgeReport — the IPC boundary', () => {
  it('accepts the shape', () => {
    const r = rep(['h:a'], [card('h\0c1', 'c:h:S1', 'h:a'), card('h\0c2', 'a:h:c2')])
    expect(parseBadgeReport(r)).toEqual(r)
  })

  it.each([
    null, 'x', 42, {}, { sessions: 'a', cards: [] }, { sessions: [1], cards: [] }, { sessions: [], cards: {} },
    { sessions: [], cards: [{ id: 1, fallback: 'f' }] }, { sessions: [], cards: [{ id: 'i' }] },
    { sessions: [], cards: [{ id: 'i', fallback: 'f', session: 5 }] }, { sessions: [], cards: [null] },
  ])('rejects %j', (bad) => {
    expect(parseBadgeReport(bad)).toBeNull()
  })

  it('rejects a report larger than any real window could send', () => {
    expect(parseBadgeReport({ sessions: Array.from({ length: 10_001 }, (_, i) => `h:${i}`), cards: [] })).toBeNull()
    expect(parseBadgeReport({ sessions: [], cards: Array.from({ length: 10_001 }, (_, i) => card(`c${i}`, `a:h:${i}`)) })).toBeNull()
  })

  it('rejects a string longer than any id or key could be (the entry cap alone does not bound the bytes)', () => {
    const long = 'x'.repeat(MAX_STRING + 1)
    expect(parseBadgeReport({ sessions: [long], cards: [] })).toBeNull()
    expect(parseBadgeReport({ sessions: [], cards: [card(long, 'a:h:1')] })).toBeNull()
    expect(parseBadgeReport({ sessions: [], cards: [card('c1', long)] })).toBeNull()
    expect(parseBadgeReport({ sessions: [], cards: [card('c1', 'a:h:1', long)] })).toBeNull()
    const edge = 'x'.repeat(MAX_STRING)
    expect(parseBadgeReport({ sessions: [edge], cards: [card(edge, edge, edge)] })).not.toBeNull()
  })

  it('drops unknown extra fields', () => {
    expect(parseBadgeReport({ sessions: ['h:a'], cards: [], extra: 1 })).toEqual(rep(['h:a']))
  })
})

describe('BadgeCenter', () => {
  const setup = () => {
    const apply = vi.fn()
    return { apply, center: new BadgeCenter(apply) }
  }

  it('sets the union count and recomputes on every window\'s report', () => {
    const { apply, center } = setup()
    center.set(1, rep(['h:a']))
    expect(apply).toHaveBeenLastCalledWith(1)
    center.set(2, rep(['h:a', 'h:b']))
    expect(apply).toHaveBeenLastCalledWith(2)
    center.set(1, rep([]))
    expect(apply).toHaveBeenLastCalledWith(2)
  })

  it('a window\'s new report replaces its previous one', () => {
    const { apply, center } = setup()
    center.set(1, rep(['h:a', 'h:b']))
    center.set(1, rep(['h:a']))
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('dropping a window recomputes without it; dropping the last clears to 0', () => {
    const { apply, center } = setup()
    center.set(1, rep(['h:a']))
    center.set(2, rep(['h:b']))
    center.drop(1)
    expect(apply).toHaveBeenLastCalledWith(1)
    center.drop(2)
    expect(apply).toHaveBeenLastCalledWith(0)
  })

  it('dropping a window that has no report does nothing', () => {
    const { apply, center } = setup()
    center.drop(9)
    expect(apply).not.toHaveBeenCalled()
  })

  it('applies only when the number changes', () => {
    const { apply, center } = setup()
    center.set(1, rep(['h:a']))
    center.set(1, rep(['h:b']))
    center.set(2, rep(['h:b']))
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('clear() applies 0 once at start-up even though nothing was reported (a stale Dock badge from a crashed run)', () => {
    const { apply, center } = setup()
    center.clear()
    expect(apply).toHaveBeenCalledExactlyOnceWith(0)
    center.set(1, rep([]))
    expect(apply).toHaveBeenCalledTimes(1)
  })
})

// A webContents stand-in: an emitter with an id and an `isDestroyed`.
function fakeSender(id: number) {
  return Object.assign(new EventEmitter(), { id })
}

describe('submitBadgeReport — one `badge:set`', () => {
  const setup = () => {
    const apply = vi.fn()
    const center = new BadgeCenter(apply)
    return { apply, center, sender: fakeSender(5) }
  }

  it('a valid report is recorded for the sender and counted', () => {
    const { apply, center, sender } = setup()
    expect(submitBadgeReport(center, sender, rep(['h:a']))).toBe(true)
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('a malformed report is ignored whole: nothing recorded, an earlier report stays', () => {
    const { apply, center, sender } = setup()
    submitBadgeReport(center, sender, rep(['h:a']))
    apply.mockClear()
    expect(submitBadgeReport(center, sender, { sessions: 'no' })).toBe(false)
    expect(apply).not.toHaveBeenCalled()
  })

  it('listens once however many reports a window sends (no listener pile-up)', () => {
    const { center, sender } = setup()
    for (let i = 0; i < 25; i++) submitBadgeReport(center, sender, rep([`h:${i}`]))
    expect(sender.listenerCount('destroyed')).toBe(1)
  })
})

describe('attachBadgeSender — when a window\'s report is dropped', () => {
  const nav = (over: Record<string, unknown> = {}) => ({ isMainFrame: true, isSameDocument: false, url: 'app://./index.html', ...over })
  const armed = () => {
    const apply = vi.fn()
    const center = new BadgeCenter(apply)
    const sender = fakeSender(7)
    center.set(7, rep(['h:a']))
    center.set(8, rep(['h:b']))
    attachBadgeSender(center, sender)
    apply.mockClear()
    return { apply, center, sender }
  }

  it('the window closing drops its report', () => {
    const { apply, sender } = armed()
    sender.emit('destroyed')
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('the renderer going away drops its report', () => {
    const { apply, sender } = armed()
    sender.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('a main-frame navigation (a reload) keeps the report until the next document is there, then drops it', () => {
    const { apply, sender } = armed()
    sender.emit('did-start-navigation', nav())
    expect(apply).not.toHaveBeenCalled()
    sender.emit('did-navigate', {}, 'app://./index.html')
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('a load that ends in an error page drops its report', () => {
    const { apply, sender } = armed()
    for (const e of ['did-fail-provisional-load', 'did-fail-load']) sender.emit(e, {}, -102, 'ERR_CONNECTION_REFUSED', 'http://x/', true)
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('an aborted load (-3) or a sub-frame\'s failure does not: the document is still there', () => {
    const { apply, sender } = armed()
    sender.emit('did-fail-provisional-load', {}, -3, 'ERR_ABORTED', 'http://x/', true)
    sender.emit('did-fail-provisional-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://x/', false)
    expect(apply).not.toHaveBeenCalled()
  })

  it('a document whose HTML stops half way (did-fail-load alone) does not: it is there and runs', () => {
    const { apply, sender } = armed()
    sender.emit('did-fail-load', {}, -355, 'ERR_INCOMPLETE_CHUNKED_ENCODING', 'http://x/', true)
    expect(apply).not.toHaveBeenCalled()
  })

  it('only that window\'s report goes; the other window\'s stays', () => {
    const { apply, center, sender } = armed()
    sender.emit('render-process-gone', {}, { reason: 'killed' })
    center.set(8, rep(['h:b'])) // unchanged
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('attaching twice to one sender listens once (a window reports many times)', () => {
    const { center, sender } = armed()
    attachBadgeSender(center, sender)
    attachBadgeSender(center, sender)
    expect(sender.listenerCount('destroyed')).toBe(1)
    expect(sender.listenerCount('render-process-gone')).toBe(1)
    expect(sender.listenerCount('did-navigate')).toBe(1)
    expect(sender.listenerCount('did-fail-provisional-load')).toBe(1)
  })

  it('a window reporting again after a reload is counted afresh', () => {
    const { apply, center, sender } = armed()
    sender.emit('did-navigate')
    center.set(7, rep(['h:a', 'h:z']))
    expect(apply).toHaveBeenLastCalledWith(3)
  })
})

// A late `badge:set` of a document that has been replaced must not bring the dropped report back. The preload mints one id
// per document and sends it with every report; main marks the window's current id stale when that document is replaced
// (or its renderer is gone), and refuses reports carrying a stale id. The new document has a new id.
describe('submitBadgeReport — a late report of a document that is over', () => {
  const nav = () => ({ isMainFrame: true, isSameDocument: false })
  const setup = () => {
    const apply = vi.fn()
    const center = new BadgeCenter(apply)
    return { apply, center, sender: fakeSender(5) }
  }

  it('once the old document is replaced, a report of it is refused; the new document\'s is taken', () => {
    const { apply, center, sender } = setup()
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(true)
    sender.emit('did-navigate')
    expect(apply).toHaveBeenLastCalledWith(0)
    apply.mockClear()
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(false)
    expect(apply).not.toHaveBeenCalled()
    expect(submitBadgeReport(center, sender, rep(['h:b']), 'doc-B')).toBe(true)
    expect(apply).toHaveBeenLastCalledWith(1)
  })

  it('the new document reporting before the old one\'s late report is not overwritten by it', () => {
    const { apply, center, sender } = setup()
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    sender.emit('did-navigate')
    submitBadgeReport(center, sender, rep(['h:b', 'h:c']), 'doc-B')
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    expect(apply).toHaveBeenLastCalledWith(2)
  })

  it('a renderer that went away stales its document too', () => {
    const { center, sender } = setup()
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    sender.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(false)
  })

  it('a first report that comes after the navigation started is still the old document\'s: gone once it is replaced (#4396)', () => {
    const { apply, center, sender } = setup()
    attachBadgeSender(center, sender) // at the window's creation
    sender.emit('did-start-navigation', nav())
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(true)
    for (const e of ['did-fail-provisional-load', 'did-fail-load']) sender.emit(e, {}, -102, 'ERR_CONNECTION_REFUSED', 'http://x/', true) // nobody reports after this one
    expect(apply).toHaveBeenLastCalledWith(0)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(false)
  })

  it('a navigation that comes to nothing (blocked, a download, a 204, stopped) changes nothing: later reports count', () => {
    const { apply, center, sender } = setup()
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    sender.emit('did-start-navigation', nav())
    sender.emit('did-stop-loading')
    expect(apply).toHaveBeenLastCalledWith(1)
    expect(submitBadgeReport(center, sender, rep(['h:a', 'h:b']), 'doc-A')).toBe(true)
    expect(apply).toHaveBeenLastCalledWith(2)
  })

  it('a report with no document id (an older preload) is taken as before, even beside stale ids', () => {
    const { center, sender } = setup()
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    sender.emit('did-navigate') // doc-A is stale now
    expect(submitBadgeReport(center, sender, rep(['h:a']))).toBe(true)
    expect(submitBadgeReport(center, sender, rep(['h:a']), undefined)).toBe(true)
  })

  it('a second navigation with no report in between stales nothing more: only doc-A is over, doc-B is taken', () => {
    const { center, sender } = setup()
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(true) // attaches the listeners
    sender.emit('did-navigate')
    sender.emit('did-navigate')
    expect(submitBadgeReport(center, sender, rep(['h:b']), 'doc-B')).toBe(true)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')).toBe(false)
  })

  it('stale ids are remembered per window and bounded', () => {
    const { center, sender } = setup()
    for (let i = 0; i < 40; i++) {
      expect(submitBadgeReport(center, sender, rep(['h:a']), `doc-${i}`)).toBe(true)
      sender.emit('did-navigate')
    }
    // the latest ones are refused; the bound drops the oldest (a document that old has long been gone)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-39')).toBe(false)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-38')).toBe(false)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'doc-0')).toBe(true)
  })

  it('another window\'s documents are unaffected', () => {
    const { center, sender } = setup()
    const other = fakeSender(6)
    submitBadgeReport(center, sender, rep(['h:a']), 'doc-A')
    submitBadgeReport(center, other, rep(['h:z']), 'doc-A') // same id in another window: its own document
    sender.emit('did-navigate')
    expect(submitBadgeReport(center, other, rep(['h:z']), 'doc-A')).toBe(true)
  })

  it('an over-long or non-string document id counts as none', () => {
    const { center, sender } = setup()
    expect(submitBadgeReport(center, sender, rep(['h:a']), 'x'.repeat(MAX_STRING + 1))).toBe(true)
    expect(submitBadgeReport(center, sender, rep(['h:a']), 42 as unknown as string)).toBe(true)
  })
})

describe('registerBadgeIpc — windows are watched from their creation', () => {
  beforeEach(() => { h.app.setBadgeCount.mockClear() })
  const open = (id: number) => {
    const wc = fakeSender(id)
    const win = Object.assign(new EventEmitter(), { webContents: wc as typeof wc | undefined })
    h.app.listeners['browser-window-created']({}, win)
    return { win, wc }
  }
  const events = ['destroyed', 'render-process-gone', 'did-navigate', 'did-fail-provisional-load']

  it('listens once per window, before any report, and reports add nothing', () => {
    registerBadgeIpc()
    const { win, wc } = open(1)
    for (const e of events) expect(wc.listenerCount(e), e).toBe(1)
    for (let i = 0; i < 3; i++) h.ipc['badge:set']({ sender: wc }, rep([`h:${i}`]), 'doc-A')
    for (const e of events) expect(wc.listenerCount(e), e).toBe(1)
    expect(win.listenerCount('closed')).toBe(1)
  })

  it('a closed window leaves nothing in the count, whichever of its two events comes; the other window stays', () => {
    registerBadgeIpc()
    const a = open(1), b = open(2), c = open(3)
    ;[a, b, c].forEach(({ wc }, i) => h.ipc['badge:set']({ sender: wc }, rep([`h:${i}`]), 'doc'))
    expect(h.app.setBadgeCount).toHaveBeenLastCalledWith(3)
    a.win.webContents = undefined // Electron: gone by the time `closed` fires
    a.win.emit('closed')
    expect(h.app.setBadgeCount).toHaveBeenLastCalledWith(2)
    expect(a.win.listenerCount('closed')).toBe(0)
    b.wc.emit('destroyed')
    expect(h.app.setBadgeCount).toHaveBeenLastCalledWith(1)
  })
})
