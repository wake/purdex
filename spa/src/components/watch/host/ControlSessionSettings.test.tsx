// The 設定 tab's tmux control-connection section: drawn only while this host lists a `control` row; open / show-in-lists.
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { ControlSessionSettings } from './ControlSessionSettings'
import { useSessionStore } from '../../../stores/useSessionStore'
import { useHostStore } from '../../../stores/useHostStore'
import { useI18nStore } from '../../../stores/useI18nStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useWorkspaceStore } from '../../../stores/useWorkspaceStore'
import { useShownHostsStore } from '../../../stores/useShownHostsStore'
import { useControlSessionPrefsStore } from '../../../stores/useControlSessionPrefsStore'
import type { Session } from '../../../lib/host-api'

const H = 'h1'
const t = (k: string) => useI18nStore.getState().t(k)
const CTRL: Session = { code: 'ctl001', name: 'pdx-control', cwd: '/', mode: 'terminal', control: true }
const openButton = () => screen.getByRole('button', { name: t('common.open') })
const toggle = () => screen.getByRole('switch', { name: t('watch.control.show') })

beforeEach(() => {
  cleanup()
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  useWorkspaceStore.getState().reset()
  useHostStore.setState({ hosts: { [H]: { id: H, name: H, ip: '1', port: 1, order: 0 } }, hostOrder: [H], runtime: { [H]: { status: 'connected' } } })
  useShownHostsStore.setState({ ids: [H] })
  useControlSessionPrefsStore.setState({ shownByHost: {} })
  useSessionStore.setState({ sessions: { [H]: [CTRL] } })
})

describe('ControlSessionSettings', () => {
  it('draws nothing while the host lists no control row', () => {
    useSessionStore.setState({ sessions: { [H]: [{ ...CTRL, control: undefined }], other: [CTRL] } })
    const { container } = render(<ControlSessionSettings hostId={H} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the row name with an open button, and the switch off by default; no description', () => {
    render(<ControlSessionSettings hostId={H} />)
    expect(screen.getByText(t('watch.control.title'))).toBeInTheDocument()
    expect(screen.getByText('pdx-control')).toBeInTheDocument()
    expect(openButton()).toBeEnabled()
    expect(toggle()).toHaveAttribute('aria-checked', 'false')
  })

  it('the switch writes this host only', () => {
    render(<ControlSessionSettings hostId={H} />)
    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-checked', 'true')
    expect(useControlSessionPrefsStore.getState().shownByHost).toEqual({ [H]: true })
  })

  it('open: opens the session with the switch off, and a second press switches to that tab', () => {
    render(<ControlSessionSettings hostId={H} />)
    fireEvent.click(openButton())
    const { tabOrder, tabs } = useTabStore.getState()
    expect(tabOrder).toHaveLength(1)
    expect(tabs[tabOrder[0]].layout).toMatchObject({ pane: { content: { kind: 'tmux-session', hostId: H, sessionCode: 'ctl001' } } })
    fireEvent.click(openButton())
    expect(useTabStore.getState().tabOrder).toHaveLength(1)
  })

  it('open is disabled for a disconnected host', () => {
    render(<ControlSessionSettings hostId={H} />)
    act(() => { useHostStore.setState({ runtime: { [H]: { status: 'disconnected' } } }) })
    expect(openButton()).toBeDisabled()
  })

  it('open is disabled while the daemon is connected but tmux is unavailable', () => {
    useHostStore.setState({ runtime: { [H]: { status: 'connected', tmuxState: 'unavailable' } } })
    render(<ControlSessionSettings hostId={H} />)
    expect(openButton()).toBeDisabled()
  })

  it('open is disabled for a host hidden in this workbench', () => {
    useShownHostsStore.setState({ ids: [] })
    render(<ControlSessionSettings hostId={H} />)
    expect(openButton()).toBeDisabled()
  })
})
