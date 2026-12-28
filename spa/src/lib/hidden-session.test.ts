import { describe, it, expect, beforeEach } from 'vitest'
import { isHiddenSession } from './hidden-session'
import { useControlSessionPrefsStore } from '../stores/useControlSessionPrefsStore'
import { STORAGE_KEYS } from './storage'
import { sessionForFile } from './quick-open/quick-open-shortcuts'
import type { Session } from './host-api'

const session = (over: Partial<Session> = {}): Session => ({ code: 'c', name: 'pdx-control', cwd: '/', mode: 'terminal', ...over })

beforeEach(() => {
  localStorage.clear()
  useControlSessionPrefsStore.setState({ shownByHost: {} })
})

describe('isHiddenSession', () => {
  it('a control row is hidden by default and shown once its host is switched on', () => {
    expect(isHiddenSession('h1', session({ control: true }))).toBe(true)
    useControlSessionPrefsStore.getState().setShown('h1', true)
    expect(isHiddenSession('h1', session({ control: true }))).toBe(false)
  })

  it('a row without `control` is never hidden, whatever its name', () => {
    expect(isHiddenSession('h1', session())).toBe(false)
    expect(isHiddenSession('h1', session({ control: false }))).toBe(false)
  })

  it('one host\'s switch does not touch another host', () => {
    useControlSessionPrefsStore.getState().setShown('h2', true)
    useControlSessionPrefsStore.getState().setShown('h1', true)
    useControlSessionPrefsStore.getState().setShown('h1', false)
    expect(isHiddenSession('h1', session({ control: true }))).toBe(true)
    expect(isHiddenSession('h2', session({ control: true }))).toBe(false)
  })

  it('persists only shownByHost under its own key', () => {
    useControlSessionPrefsStore.getState().setShown('h1', true)
    const raw = localStorage.getItem(STORAGE_KEYS.CONTROL_SESSION_PREFS)
    expect(raw && JSON.parse(raw).state).toEqual({ shownByHost: { h1: true } })
  })

  it.each([null, 'false', { h1: 'yes', h2: true }])('stored junk %j: only boolean switches survive, nothing throws', async (shownByHost) => {
    localStorage.setItem(STORAGE_KEYS.CONTROL_SESSION_PREFS, JSON.stringify({ state: { shownByHost }, version: 1 }))
    await useControlSessionPrefsStore.persist.rehydrate()
    expect(isHiddenSession('h1', session({ control: true }))).toBe(true)
    expect(isHiddenSession('h2', session({ control: true }))).toBe(shownByHost === null || typeof shownByHost === 'string')
  })

  it('a switch another window wrote is kept when this window writes its own', () => {
    const newValue = JSON.stringify({ state: { shownByHost: { h1: true } }, version: 1 })
    localStorage.setItem(STORAGE_KEYS.CONTROL_SESSION_PREFS, newValue)
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.CONTROL_SESSION_PREFS, newValue, storageArea: localStorage }))
    useControlSessionPrefsStore.getState().setShown('h2', true)
    expect(useControlSessionPrefsStore.getState().shownByHost).toEqual({ h1: true, h2: true })
  })
})

describe('sessionForFile (quick open from an editor tab)', () => {
  it('never picks the control row, whose cwd is the whole home directory, even when it is switched on', () => {
    useControlSessionPrefsStore.getState().setShown('h1', true)
    const control = session({ control: true, cwd: '/Users/me' })
    const work = session({ code: 'w', name: 'work', cwd: '/Users/me/repo' })
    expect(sessionForFile([control, work], '/Users/me/notes.md')).toBeUndefined()
    expect(sessionForFile([control, work], '/Users/me/repo/a.ts')).toBe(work)
  })
})
