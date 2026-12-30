// Runs mini-browser.html's inline script against its own markup; the module script's two functions are set by hand.
import { describe, it, expect, afterEach, vi } from 'vitest'
import html from '../../../mini-browser.html?raw'
import { normalizeUrl } from '../url-utils'
import { loadErrorReason } from '../browser-load-error'

const win = window as unknown as Record<string, unknown>

function load(locale: string, extraApi: object = {}) {
  let push: (id: string, state: unknown) => void = () => {}
  const api = {
    navigateBrowserView: vi.fn(),
    browserViewReload: vi.fn(),
    requestBrowserViewState: vi.fn(),
    onBrowserViewStateUpdate: (cb: typeof push) => { push = cb; return () => {} },
    ...extraApi,
  }
  win.electronAPI = api
  localStorage.setItem('purdex-i18n', JSON.stringify({ state: { activeLocaleId: locale } }))
  const page = new DOMParser().parseFromString(html, 'text/html')
  const script = [...page.querySelectorAll('body script:not([type])')].map((s) => s.textContent).join('\n')
  page.querySelectorAll('script').forEach((s) => s.remove())
  document.body.innerHTML = page.body.innerHTML
  new Function(script)()
  const el = (id: string) => document.getElementById(id)!
  const send = (extra: object) => push('', { url: 'http://localhost:1/', isLoading: false, ...extra })
  const enter = (value: string) => {
    ;(el('url-input') as HTMLInputElement).value = value
    el('url-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  }
  return { api, el, send, enter }
}

afterEach(() => {
  delete win.electronAPI
  delete win.normalizeUrl
  delete win.loadErrorReason
  localStorage.removeItem('purdex-i18n')
  document.body.innerHTML = ''
})

describe('mini-browser.html', () => {
  it('Enter does nothing until the module has loaded, then navigates to the normalized url', () => {
    const { api, enter } = load('en')
    enter('localhost:3000')
    expect(api.navigateBrowserView).not.toHaveBeenCalled()
    win.normalizeUrl = normalizeUrl
    enter('localhost:3000')
    expect(api.navigateBrowserView).toHaveBeenCalledWith('', 'http://localhost:3000/')
  })

  it.each([
    ['en', "Can't load the page (-2)", 'Retry'],
    ['zh-TW', '無法載入網頁（-2）', '重試'],
  ])('shows the error page in %s, with the url as text', (locale, reason, retry) => {
    win.loadErrorReason = loadErrorReason
    const { api, el, send } = load(locale)
    expect(el('load-error').hidden).toBe(true)
    send({ error: { code: -2, url: 'http://x/<b>y</b>' } })
    expect(el('load-error').hidden).toBe(false)
    expect(el('error-reason').textContent).toBe(reason)
    expect(el('error-url').textContent).toBe('http://x/<b>y</b>')
    expect(el('error-url').children).toHaveLength(0)
    expect(el('error-retry').textContent!.trim()).toBe(retry)
    el('error-retry').click()
    expect(api.browserViewReload).toHaveBeenCalledWith('')
    send({ error: { code: -2, url: 'u' }, isLoading: true })
    expect(el('load-error').hidden).toBe(true)
    send({})
    expect(el('load-error').hidden).toBe(true)
  })

  it.each([
    ['en', {}],
    ['zh-TW', { openExternal: '在瀏覽器中開啟', copyUrl: '複製網址', moveToTab: '在主視窗重新開啟此網址', devTools: '開發者工具' }],
  ])('"⋯" asks main for the native menu in %s', (locale, labels) => {
    const browserViewMenu = vi.fn()
    const { el } = load(locale, { browserViewMenu })
    vi.spyOn(el('btn-menu'), 'getBoundingClientRect').mockReturnValue({ left: 12, bottom: 34 } as DOMRect)
    el('btn-menu').click()
    expect(browserViewMenu.mock.calls).toEqual([['', { x: 12, y: 34 }, labels]])
  })

  it('hides "⋯" when the App has no native menu', () => {
    expect(load('en').el('btn-menu').style.display).toBe('none')
  })

  // The reply to an earlier request could arrive before the module script has run.
  it('asks for the state only once the module scripts have run', () => {
    const { api } = load('en')
    expect(api.requestBrowserViewState).not.toHaveBeenCalled()
    document.dispatchEvent(new Event('DOMContentLoaded'))
    expect(api.requestBrowserViewState).toHaveBeenCalled()
  })
})
