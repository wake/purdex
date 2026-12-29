import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { SessionPanelSplit } from './SessionPanelSplit'
import { clearAllPanels, conversationBinding, openPanel, readPanel } from '../../lib/conversations/panel-memory'

const PANE = 'pane-1'
const A = conversationBinding('h', 'a')
const B = conversationBinding('h', 'b')

const mount = (binding: string) => (
  <SessionPanelSplit paneKey={PANE} binding={binding} turns={[]} active visible status="idle" capabilities={undefined} widthOverride={1200}>
    <div>view</div>
  </SessionPanelSplit>
)

describe('SessionPanelSplit rebind', () => {
  afterEach(() => { cleanup(); clearAllPanels() })

  it('the files panel survives a conversation change, back is cleared', () => {
    openPanel(PANE, A, { kind: 'changes' })
    openPanel(PANE, A, { kind: 'files', hostId: 'h', sessionCode: 's', tmuxInstance: 'i' }, { keepBack: true })
    const { rerender } = render(mount(A))
    rerender(mount(B))
    expect(readPanel(PANE)).toMatchObject({ binding: B })
    expect(readPanel(PANE)?.back).toBeUndefined()
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
  })

  it('the changes panel is closed by a conversation change', () => {
    openPanel(PANE, A, { kind: 'changes' })
    const { rerender } = render(mount(A))
    act(() => { rerender(mount(B)) })
    expect(readPanel(PANE)).toBeUndefined()
  })
})
