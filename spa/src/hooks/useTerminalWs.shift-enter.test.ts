// spa/src/hooks/useTerminalWs.shift-enter.test.ts — what Shift+Enter sends.
//
// In a Claude Code session the newline goes as a bracketed paste, so CC gets a literal LF. A bare "\n" is Ctrl+J to
// tmux, which under `extended-keys always` reaches CC as a key (CSI 27;5;106~); CC's Ctrl+J newline keeps the space it
// owes after an [Image #N] chip, and that space then lands before the first character of the new line.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type RefObject } from 'react'
import { render } from '@testing-library/react'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { useTerminalWs } from './useTerminalWs'

const captured = vi.hoisted(() => ({ send: undefined as ((data: string) => void) | undefined }))

vi.mock('../lib/ws', () => ({
  connectTerminal: vi.fn(() => {
    const send = vi.fn()
    captured.send = send
    return { send, resize: vi.fn(), close: vi.fn() }
  }),
}))

interface PaneRefs {
  term: RefObject<Terminal | null>
  fit: RefObject<FitAddon | null>
  container: RefObject<HTMLDivElement | null>
}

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

function Harness({ refs, agentType }: { refs: PaneRefs; agentType?: string }) {
  useTerminalWs({
    wsUrl: 'ws://1.2.3.4:7860/ws/terminal/a',
    termRef: refs.term,
    fitAddonRef: refs.fit,
    containerRef: refs.container,
    agentType,
    onReady: () => {},
    onDisconnect: () => {},
    onReconnect: () => {},
  })
  return createElement('div')
}

function shiftEnter(refs: PaneRefs): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
  refs.container.current!.dispatchEvent(ev)
  return ev
}

const PASTED_NEWLINE = '\x1b[200~\n\x1b[201~'

beforeEach(() => { captured.send = undefined })

describe('useTerminalWs Shift+Enter', () => {
  it('in a Claude Code session: sends the newline as a bracketed paste', () => {
    const refs = makeRefs()
    render(createElement(Harness, { refs, agentType: 'cc' }))
    const ev = shiftEnter(refs)
    expect(captured.send).toHaveBeenCalledTimes(1)
    expect(captured.send).toHaveBeenCalledWith(PASTED_NEWLINE)
    expect(ev.defaultPrevented).toBe(true)
  })

  it.each([undefined, 'codex', 'opencode'])('agent type %s: sends a bare newline, as before', (agentType) => {
    const refs = makeRefs()
    render(createElement(Harness, { refs, agentType }))
    shiftEnter(refs)
    expect(captured.send).toHaveBeenCalledTimes(1)
    expect(captured.send).toHaveBeenCalledWith('\n')
  })

  it('reads the agent type at the keypress: Claude Code started after the terminal connected', () => {
    const refs = makeRefs()
    const view = render(createElement(Harness, { refs }))
    view.rerender(createElement(Harness, { refs, agentType: 'cc' }))
    shiftEnter(refs)
    expect(captured.send).toHaveBeenCalledWith(PASTED_NEWLINE)
  })
})
