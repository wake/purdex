import { afterEach, describe, expect, it, vi } from 'vitest'
import './browser-shortcuts'
import { getTabShortcutHandler } from './tab-shortcut-registry'
import type { Pane, Tab } from '../types/tab'

const CALLS = { 'go-back': 'browserViewGoBack', 'go-forward': 'browserViewGoForward', reload: 'browserViewReload', print: 'browserViewPrint' } as const

afterEach(() => { delete (window as unknown as Record<string, unknown>).electronAPI })

function press(action: keyof typeof CALLS, hostId: string | undefined, without?: string) {
  const api: Record<string, unknown> = { openBrowserView: vi.fn(), openHostBrowserView: vi.fn(), [CALLS[action]]: vi.fn() }
  if (without) delete api[without]
  ;(window as unknown as Record<string, unknown>).electronAPI = api
  const pane = { id: 'p', content: { kind: 'browser', url: 'http://localhost:3000/', ...(hostId === undefined ? {} : { hostId }) } } as Pane
  getTabShortcutHandler('browser', action)!({} as Tab, pane)
  return api[CALLS[action]]
}

describe.each(Object.keys(CALLS) as (keyof typeof CALLS)[])('%s', (action) => {
  it.each([['a plain pane', undefined], ['a host pane', 'h1']])('%s: reaches its view', (_name, hostId) => {
    expect(press(action, hostId)).toHaveBeenCalledWith('p')
  })

  // The view left under the pane's id belongs to what the pane showed before.
  it.each([
    ['a malformed host id', '', undefined],
    ['an App without openHostBrowserView', 'h1', 'openHostBrowserView'],
  ])('%s: steers nothing', (_name, hostId, without) => {
    expect(press(action, hostId, without)).not.toHaveBeenCalled()
  })
})

it('focus-url names the pane it is for', () => {
  const heard = vi.fn()
  const listener = (e: Event) => heard((e as CustomEvent).detail)
  document.addEventListener('browser:focus-url', listener)
  getTabShortcutHandler('browser', 'focus-url')!({} as Tab, { id: 'p', content: { kind: 'browser', url: '' } } as Pane)
  document.removeEventListener('browser:focus-url', listener)
  expect(heard.mock.calls).toEqual([['p']])
})
