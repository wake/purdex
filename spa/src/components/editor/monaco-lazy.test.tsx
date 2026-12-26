import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const order = vi.hoisted(() => [] as string[])

import { useI18nStore } from '../../stores/useI18nStore'

// Each case needs a fresh module: the lazy loader (and the module mocks above) run once.
async function mountEditor() {
  vi.resetModules()
  order.length = 0
  vi.doMock('monaco-editor/esm/nls.messages.zh-tw.js', () => { order.push('nls'); return {} })
  vi.doMock('./monaco-setup', () => { order.push('setup'); return {} })
  vi.doMock('@monaco-editor/react', () => ({ default: () => <div data-testid="ed" />, DiffEditor: () => <div /> }))
  const { Editor } = await import('./monaco-lazy')
  const r = render(<Editor {...({} as object)} />)
  await waitFor(() => expect(r.queryByTestId('ed')).not.toBeNull())
}

beforeEach(() => { vi.resetModules() })
afterEach(() => { cleanup(); useI18nStore.setState({ activeLocaleId: 'en' }) })

describe('monaco-lazy language pack', () => {
  it('zh-TW loads the pack before monaco-setup', async () => {
    useI18nStore.setState({ activeLocaleId: 'zh-TW' })
    await mountEditor()
    expect(order).toEqual(['nls', 'setup'])
  })

  it('en does not load it', async () => {
    useI18nStore.setState({ activeLocaleId: 'en' })
    await mountEditor()
    expect(order).toEqual(['setup'])
  })
})
