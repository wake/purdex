// spa/src/hooks/useTerminalWs.shift-enter.test.ts — what Shift+Enter sends.
//
// In a Claude Code session the newline goes as a bracketed paste, so CC gets a literal LF. A bare "\n" is Ctrl+J to
// tmux, which under `extended-keys always` reaches CC as a key (CSI 27;5;106~); CC's Ctrl+J newline keeps the space it
// owes after an [Image #N] chip, and that space then lands before the first character of the new line.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type RefObject } from 'react'
import { render } from '@testing-library/react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { useTerminalWs } from './useTerminalWs'
import { useHostStore } from '../stores/useHostStore'
import { useAgentStore } from '../stores/useAgentStore'
import { compositeKey } from '../lib/composite-key'

const captured = vi.hoisted(() => ({ send: undefined as ((data: string) => void) | undefined }))

vi.mock('../lib/ws', () => ({
  connectTerminal: vi.fn(() => {
    const send = vi.fn()
    captured.send = send
    return { send, resize: vi.fn(), close: vi.fn() }
  }),
}))

const HOST = 'h1'
const SESSION = 'abc123'
const PASTED_NEWLINE = '\x1b[200~\n\x1b[201~'

interface PaneRefs {
  term: RefObject<Terminal | null>
  fit: RefObject<FitAddon | null>
  container: RefObject<HTMLDivElement | null>
}

/** Plain ref objects, built outside React (as in the gate test). */
function makeRefs(): PaneRefs {
  const term = {
    cols: 80,
    rows: 24,
    write: vi.fn(),
    focus: vi.fn(),
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    onResize: vi.fn(() => ({ dispose: vi.fn() })),
  } as unknown as Terminal
  return {
    term: { current: term },
    fit: { current: { fit: vi.fn() } as unknown as FitAddon },
    container: { current: document.createElement('div') },
  }
}

function Harness({ refs, hostId, sessionCode }: { refs: PaneRefs; hostId?: string; sessionCode?: string }) {
  useTerminalWs({
    wsUrl: 'ws://1.2.3.4:7860/ws/terminal/abc123',
    termRef: refs.term,
    fitAddonRef: refs.fit,
    containerRef: refs.container,
    hostId,
    sessionCode,
    onReady: () => {},
    onDisconnect: () => {},
    onReconnect: () => {},
  })
  return createElement('div')
}

/** A terminal pane of SESSION on HOST, connected; returns its container. */
function mountPane(props: { hostId?: string; sessionCode?: string } = { hostId: HOST, sessionCode: SESSION }) {
  const refs = makeRefs()
  render(createElement(Harness, { refs, ...props }))
  expect(captured.send).toBeDefined()
  return refs.container
}

function shiftEnter(container: RefObject<HTMLDivElement | null>): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
  container.current!.dispatchEvent(ev)
  return ev
}

function setAgentType(sessionCode: string, agentType: string | undefined) {
  const key = compositeKey(HOST, sessionCode)
  const rest = Object.fromEntries(Object.entries(useAgentStore.getState().agentTypes).filter(([k]) => k !== key))
  useAgentStore.setState({ agentTypes: agentType ? { ...rest, [key]: agentType } : rest })
}

beforeEach(() => {
  captured.send = undefined
  useHostStore.setState({
    hosts: { [HOST]: { id: HOST, name: 'Host', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [HOST],
    runtime: { [HOST]: { status: 'connected', attachReady: true } },
    activeHostId: HOST,
  })
})

afterEach(() => {
  useHostStore.getState().reset()
  useAgentStore.setState({ agentTypes: {} })
})

describe('useTerminalWs Shift+Enter', () => {
  it('in a Claude Code session: sends the newline as a bracketed paste', () => {
    setAgentType(SESSION, 'cc')
    const ev = shiftEnter(mountPane())
    expect(captured.send).toHaveBeenCalledTimes(1)
    expect(captured.send).toHaveBeenCalledWith(PASTED_NEWLINE)
    expect(ev.defaultPrevented).toBe(true)
  })

  it.each([undefined, 'codex', 'opencode'])('agent type %s: sends a bare newline, as before', (agentType) => {
    setAgentType(SESSION, agentType)
    shiftEnter(mountPane())
    expect(captured.send).toHaveBeenCalledTimes(1)
    expect(captured.send).toHaveBeenCalledWith('\n')
  })

  it('Claude Code in another session does not count', () => {
    setAgentType('other1', 'cc')
    shiftEnter(mountPane())
    expect(captured.send).toHaveBeenCalledWith('\n')
  })

  it('a pane without a session code sends a bare newline', () => {
    setAgentType(SESSION, 'cc')
    shiftEnter(mountPane({ hostId: HOST }))
    expect(captured.send).toHaveBeenCalledWith('\n')
  })

  it('reads the agent type at the keypress, with no render in between: CC starts, then ends', () => {
    const container = mountPane()
    // Bare store writes, outside act(): nothing re-renders or flushes effects before the key.
    setAgentType(SESSION, 'cc')
    shiftEnter(container)
    expect(captured.send).toHaveBeenLastCalledWith(PASTED_NEWLINE)
    setAgentType(SESSION, undefined)
    shiftEnter(container)
    expect(captured.send).toHaveBeenLastCalledWith('\n')
  })
})
