import { describe, it, expect, beforeEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { clearAllPanels, closePanel, conversationBinding, openPanel, readPanel } from '../../lib/conversations/panel-memory'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { ChangesButton } from './ChangesButton'

const BIND = conversationBinding('h', 's')
const caps = (daemonCapabilities: string[]) => useNexHostStore.setState({ byHost: { h: { daemonCapabilities } } } as never)
const label = () => useI18nStore.getState().t('panel.changes')
const mount = () => render(<ChangesButton paneKey="p" hostId="h" sessionId="s" />)

beforeEach(() => { cleanup(); clearAllPanels(); caps(['git.file.v1']) })

describe('ChangesButton', () => {
  it('is not drawn on a host without git.file.v1', () => {
    caps(['git.status.v1'])
    mount()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('opens the changes, reflects it in aria-pressed, and closes on the second press', () => {
    mount()
    const btn = screen.getByRole('button', { name: label() })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(readPanel('p')).toMatchObject({ binding: BIND, content: { kind: 'changes' } })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(readPanel('p')).toBeUndefined()
    expect(btn).toHaveAttribute('aria-pressed', 'false')
  })

  it('opened over a step it can go back there; another content in the panel is not pressed', () => {
    openPanel('p', BIND, { kind: 'chain', turnId: 't', firstStepId: 'x' })
    mount()
    const btn = screen.getByRole('button', { name: label() })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(readPanel('p')?.back).toEqual({ kind: 'chain', turnId: 't', firstStepId: 'x' })
    act(() => closePanel('p'))
    expect(btn).toHaveAttribute('aria-pressed', 'false')
  })
})
