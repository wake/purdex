import { describe, it, expect, afterEach } from 'vitest'
import { shouldFetchLinkPreview } from './should-fetch'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

describe('shouldFetchLinkPreview', () => {
  afterEach(() => useUISettingsStore.setState({ linkHoverPreview: true }))

  it.each(['http://a.com', 'https://a.com/x?y=1', 'HTTPS://a.com'])('fetches %s when on', (u) => {
    expect(shouldFetchLinkPreview(u)).toBe(true)
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '/rel', 'mailto:a@b.c'])('refuses %s', (u) => {
    expect(shouldFetchLinkPreview(u)).toBe(false)
  })

  it('refuses when the switch is off', () => {
    useUISettingsStore.setState({ linkHoverPreview: false })
    expect(shouldFetchLinkPreview('https://a.com')).toBe(false)
  })

  it('treats an undefined switch (before rehydrate) as on', () => {
    useUISettingsStore.setState({ linkHoverPreview: undefined as never })
    expect(shouldFetchLinkPreview('https://a.com')).toBe(true)
  })
})
