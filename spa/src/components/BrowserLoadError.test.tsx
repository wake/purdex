// What a host pane says when its host, not the page, is the problem (browser dev sites spec §3.7).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { BrowserLoadError } from './BrowserLoadError'
import { useHostStore } from '../stores/useHostStore'
import { useI18nStore } from '../stores/useI18nStore'

const initialLocale = useI18nStore.getState().activeLocaleId

beforeEach(() => {
  useHostStore.setState({ hosts: { h1: { id: 'h1', name: 'Air', ip: '10.0.0.1', port: 7860, order: 0 } }, hostOrder: ['h1'] })
})

afterEach(() => {
  cleanup()
  useI18nStore.getState().setLocale(initialLocale)
})

const show = (reason: string | undefined, url = 'http://localhost:3000/x', hostId: string | undefined = 'h1', code = -2) =>
  render(<BrowserLoadError error={{ code, url, reason }} hostId={hostId} onRetry={() => {}} />)

const CASES: [string, string, string][] = [
  ['port-closed', 'Nothing is running on port 3000 of Air', 'Air 的 port 3000 沒有服務在執行'],
  ['host-offline', "Can't reach Air", '連不到 Air'],
  ['unauthorized', 'Air needs to be paired again', 'Air 需要重新配對'],
  ['unsupported', 'Update Purdex on Air first', '請先更新 Air 的 Purdex'],
  // Still in the SPA's list: main only has not got it yet.
  ['host-missing', "Can't reach Air", '連不到 Air'],
  ['https-loopback', "https localhost isn't supported, use http", '不支援 https 的 localhost，請改用 http'],
]

describe('BrowserLoadError on a host pane', () => {
  it.each(CASES)('%s', (reason, en, zh) => {
    useI18nStore.getState().setLocale('en')
    show(reason)
    expect(screen.getByText(en)).toBeInTheDocument()
    expect(screen.getByText('http://localhost:3000/x')).toBeInTheDocument()
    cleanup()
    useI18nStore.getState().setLocale('zh-TW')
    show(reason)
    expect(screen.getByText(zh)).toBeInTheDocument()
  })

  it.each([['http://localhost/', '80'], ['https://localhost/', '443']])('a url without a port names the default one: %s', (url, port) => {
    show('port-closed', url)
    expect(screen.getByText(`Nothing is running on port ${port} of Air`)).toBeInTheDocument()
  })

  it.each(CASES.filter(([r]) => r !== 'https-loopback').map(([r]) => [r]))('a removed host, %s: not found, and no name', (reason) => {
    show(reason, 'http://localhost:3000/', 'gone')
    expect(screen.getByText('Host not found')).toBeInTheDocument()
  })

  it('a removed host still says why https is refused', () => {
    show('https-loopback', 'https://localhost:8443/', 'gone')
    expect(screen.getByText("https localhost isn't supported, use http")).toBeInTheDocument()
  })

  it.each([['other'], ['something-newer'], ['constructor'], [undefined]])('reason %s: the general text for the code', (reason) => {
    show(reason, undefined, 'h1', -102)
    expect(screen.getByText('The site refused to connect')).toBeInTheDocument()
    expect(screen.queryByText(/browser\.error/)).toBeNull()
  })

  it('a url that cannot be parsed: the general text, not a crash', () => {
    show('port-closed', 'http://', 'h1', -102)
    expect(screen.getByText('The site refused to connect')).toBeInTheDocument()
  })

  it('a pane without a host ignores a reason', () => {
    render(<BrowserLoadError error={{ code: -102, url: 'http://localhost:1/', reason: 'host-offline' }} onRetry={() => {}} />)
    expect(screen.getByText('The site refused to connect')).toBeInTheDocument()
  })
})
