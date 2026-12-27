import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import TerminalView from '../components/TerminalView'
import { dismissLink } from '../lib/terminal-link/link-hover'

vi.mock('../lib/terminal-link/link-hover', async (orig) => ({
  ...(await orig<typeof import('../lib/terminal-link/link-hover')>()),
  dismissLink: vi.fn(),
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function () {
    return {
      loadAddon: vi.fn(), open: vi.fn(), write: vi.fn(), focus: vi.fn(), dispose: vi.fn(),
      onData: vi.fn(() => ({ dispose: vi.fn() })),
      onResize: vi.fn(() => ({ dispose: vi.fn() })),
      onTitleChange: vi.fn(() => ({ dispose: vi.fn() })),
      registerLinkProvider: vi.fn(() => ({ dispose: vi.fn() })),
      buffer: { active: { getLine: () => undefined } },
      unicode: { activeVersion: '6' }, cols: 80, rows: 24,
    }
  }),
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: vi.fn(function () { return { fit: vi.fn(), dispose: vi.fn() } }) }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: vi.fn(function () { return { dispose: vi.fn(), onContextLoss: vi.fn() } }) }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: vi.fn(function () { return { dispose: vi.fn() } }) }))
vi.mock('../lib/ws', () => ({
  connectTerminal: vi.fn(() => ({ send: vi.fn(), resize: vi.fn(), close: vi.fn() })),
}))

const URL = 'ws://localhost:7860/ws/terminal/test'

describe('useTerminal link hover lifecycle', () => {
  beforeEach(() => { vi.mocked(dismissLink).mockClear() })

  it('dismisses this terminal\'s card on unmount', () => {
    const { unmount } = render(<TerminalView wsUrl={URL} />)
    vi.mocked(dismissLink).mockClear()
    unmount()
    expect(dismissLink).toHaveBeenCalledWith(expect.stringMatching(/^terminal-/))
  })

  it('dismisses when the pane stops being visible, not while it stays visible', () => {
    const { rerender } = render(<TerminalView wsUrl={URL} visible />)
    vi.mocked(dismissLink).mockClear()
    rerender(<TerminalView wsUrl={URL} visible />)
    expect(dismissLink).not.toHaveBeenCalled()
    rerender(<TerminalView wsUrl={URL} visible={false} />)
    expect(dismissLink).toHaveBeenCalledTimes(1)
  })

  it('dismisses on mousedown inside the terminal container', () => {
    const { container } = render(<TerminalView wsUrl={URL} />)
    vi.mocked(dismissLink).mockClear()
    fireEvent.mouseDown(container.querySelector('.bg-terminal-bg > div.w-full.h-full')!)
    expect(dismissLink).toHaveBeenCalled()
  })
})
