// Tab-hosted checklist (CLAUDE.md): a browser pane unmounts on tab switch, so its error page has to come back from the state main re-sends.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, screen, cleanup } from '@testing-library/react'
import { TabContent } from './TabContent'
import { BrowserPane } from './BrowserPane'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../lib/module-registry'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { createTab } from '../types/tab'

const Browser = ({ pane }: PaneRendererProps) =>
  pane.content.kind === 'browser' ? <BrowserPane paneId={pane.id} url={pane.content.url} /> : null

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('the browser error page across tab switches', () => {
  it('is back after the pane remounts and asks for the state again', () => {
    const listeners = new Set<(id: string, state: unknown) => void>()
    const api = {
      openBrowserView: vi.fn(),
      requestBrowserViewState: vi.fn(),
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    clearModuleRegistry()
    registerModule({ id: 'browser', name: 'Browser', panes: [{ kind: 'browser', component: Browser }] })
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const all = [web, dash]
    const send = () => act(() => listeners.forEach((cb) => cb(paneId, {
      url: 'http://localhost:1/', title: '', canGoBack: false, canGoForward: false, isLoading: false,
      error: { code: -102, url: 'http://localhost:1/' },
    })))

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    send()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(listeners.size).toBe(0) // really unmounted, not hidden

    rerender(<TabContent activeTab={web} allTabs={all} />)
    expect(api.requestBrowserViewState).toHaveBeenCalledTimes(2)
    send()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})
