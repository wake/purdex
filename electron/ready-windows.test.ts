import { EventEmitter } from 'node:events'
import { describe, it, expect, vi } from 'vitest'
import { ReadyWindows } from './ready-windows'

const START = { isMainFrame: true, isSameDocument: false }

function setup() {
  const onReady = vi.fn()
  const ready = new ReadyWindows(onReady)
  const wc = Object.assign(new EventEmitter(), { isDestroyed: (): boolean => false })
  ready.watch(wc) // as main does when a window is created
  const start = (over = {}) => wc.emit('did-start-navigation', { ...START, ...over })
  // The load itself failed: Electron raises both, for an error page and for an aborted one (-3, the first only).
  const fail = (code: number, isMainFrame = true) => {
    wc.emit('did-fail-provisional-load', {}, code, '', 'app://x', isMainFrame)
    if (code !== -3) wc.emit('did-fail-load', {}, code, '', 'app://x', isMainFrame)
  }
  const stop = () => wc.emit('did-stop-loading')
  return { ready, onReady, wc, start, fail, stop, has: () => ready.has(wc) }
}

describe('ReadyWindows', () => {
  it('a window is ready once its SPA said so, and is reported each time it does', () => {
    const { ready, onReady, wc, has } = setup()
    expect(has()).toBe(false)
    ready.add(wc)
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledExactlyOnceWith(wc)
  })

  it('a reload: not ready from its start until the new page says so', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    ready.add(wc)
    start()
    expect(has()).toBe(false)
    wc.emit('did-navigate')
    stop()
    expect(has()).toBe(false)
    expect(onReady).toHaveBeenCalledTimes(1)
    ready.add(wc)
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(2)
  })

  it('the new page saying so before the load has stopped stays ready', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    ready.add(wc)
    start()
    wc.emit('did-navigate')
    ready.add(wc)
    stop()
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(2)
  })

  // Blocked by the guard, a download, a 204, stop(): the page is still there and will not say ready again.
  it('a navigation that replaced nothing gives the readiness back when loading stops', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    ready.add(wc)
    start()
    start() // superseded by a second one, blocked as well
    expect(has()).toBe(false)
    stop()
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(2)
  })

  it('an aborted main-frame load (-3) replaced nothing either', () => {
    const { ready, wc, start, fail, stop, has } = setup()
    ready.add(wc)
    start()
    fail(-3)
    stop()
    expect(has()).toBe(true)
  })

  it('a sub-frame failing meanwhile says nothing about the page', () => {
    const { ready, wc, start, fail, stop, has } = setup()
    ready.add(wc)
    start()
    fail(-102, false)
    stop()
    expect(has()).toBe(true)
  })

  it('a page that is there and loses the rest of its HTML (did-fail-load alone) stays ready: it runs on', () => {
    const { ready, wc, start, stop, has } = setup()
    start()
    wc.emit('did-navigate')
    ready.add(wc)
    wc.emit('did-fail-load', {}, -355, '', 'app://x', true)
    stop()
    expect(has()).toBe(true)
  })

  it('an error page is not ready, and a blocked navigation after it does not make it so', () => {
    const { ready, wc, start, fail, stop, has } = setup()
    ready.add(wc)
    start()
    fail(-102)
    stop()
    expect(has()).toBe(false)
    start()
    stop()
    expect(has()).toBe(false)
  })

  it('a renderer that went away is not ready, during a navigation or not', () => {
    for (const navigating of [false, true]) {
      const { ready, wc, start, stop, has } = setup()
      ready.add(wc)
      if (navigating) start()
      wc.emit('render-process-gone')
      stop()
      expect(has()).toBe(false)
    }
  })

  it('a window that never said ready is not made so by a load that stops', () => {
    const { onReady, start, fail, stop, has } = setup()
    start()
    fail(-3)
    stop()
    expect(has()).toBe(false)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('a page that was replaced before the new one said ready: stopping later gives nothing back', () => {
    const { ready, wc, start, fail, stop, has } = setup()
    ready.add(wc)
    start()
    wc.emit('did-navigate')
    start() // the new page is sent on before it said ready
    fail(-3)
    stop()
    expect(has()).toBe(false)
  })

  // Its `spa:ready` was already queued when the navigation started: sending to it now would lose what is sent.
  it.each([['its first', false], ['a repeated', true]])('%s ready of the page being left does not count once it is replaced', (_name, before) => {
    const { ready, onReady, wc, start, stop, has } = setup()
    if (before) ready.add(wc)
    onReady.mockClear()
    start()
    ready.add(wc)
    expect(has()).toBe(false)
    wc.emit('did-navigate')
    stop()
    expect(has()).toBe(false)
    expect(onReady).not.toHaveBeenCalled()
    ready.add(wc) // the new page
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it('a ready said during a navigation that replaced nothing counts when loading stops', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    start()
    ready.add(wc)
    expect(has()).toBe(false)
    stop()
    expect(has()).toBe(true)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("the SPA's own routing and sub-frames change nothing", () => {
    const { ready, wc, start, has } = setup()
    ready.add(wc)
    start({ isSameDocument: true })
    start({ isMainFrame: false })
    expect(has()).toBe(true)
  })

  it('a closed window is forgotten, and a load that stops afterwards does not bring it back', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    ready.add(wc)
    start()
    ready.delete(wc)
    stop()
    expect(has()).toBe(false)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it('a destroyed window is not given back: nothing may be sent to it', () => {
    const { ready, onReady, wc, start, stop, has } = setup()
    ready.add(wc)
    start()
    wc.isDestroyed = () => true
    stop()
    expect(has()).toBe(false)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it('a window it was never told of is not ready', () => {
    const { ready, onReady } = setup()
    const other = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    ready.add(other)
    expect(ready.has(other)).toBe(false)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('counts its pages: only one that replaced the last is another', () => {
    const { ready, wc, start, fail, stop } = setup()
    const first = ready.pageOf(wc)
    start(); stop() // a download
    start(); fail(-3); stop()
    expect(ready.pageOf(wc)).toBe(first)
    const seen = new Set([first])
    for (const replace of [() => wc.emit('did-navigate'), () => fail(-6), () => wc.emit('render-process-gone')]) {
      start(); replace()
      seen.add(ready.pageOf(wc))
    }
    expect(seen.size).toBe(4)
  })
})
