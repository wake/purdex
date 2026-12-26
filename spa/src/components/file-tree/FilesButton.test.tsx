import { describe, it, expect, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { clearAllPanels, conversationBinding, openPanel, readPanel } from '../../lib/conversations/panel-memory'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { FilesButton } from './FilesButton'

const caps = (daemonCapabilities: string[]) => useNexHostStore.setState({ byHost: { h: { daemonCapabilities } } } as never)
const label = () => useI18nStore.getState().t('file_tree.panel_title')
const mount = () => render(<FilesButton paneKey="p" hostId="h" sessionId="sid" sessionCode="code" />)

beforeEach(() => { cleanup(); clearAllPanels(); caps(['fs.tree.v1']) })

describe('FilesButton', () => {
  it('is not drawn on a host without fs.tree.v1', () => {
    caps(['git.file.v1'])
    mount()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('opens the files panel with the host and session code, reflects it in aria-pressed, closes on the second press', () => {
    mount()
    const btn = screen.getByRole('button', { name: label() })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(btn)
    expect(readPanel('p')).toMatchObject({ binding: conversationBinding('h', 'sid'), content: { kind: 'files', hostId: 'h', sessionCode: 'code' } })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(readPanel('p')).toBeUndefined()
    expect(btn).toHaveAttribute('aria-pressed', 'false')
  })

  it('opened over a step it can go back there, like the changes button', () => {
    openPanel('p', conversationBinding('h', 'sid'), { kind: 'chain', turnId: 't', firstStepId: 'x' })
    mount()
    fireEvent.click(screen.getByRole('button', { name: label() }))
    expect(readPanel('p')?.back).toEqual({ kind: 'chain', turnId: 't', firstStepId: 'x' })
  })

  it('an open files panel of an older tmux session of the same conversation follows the current one', () => {
    openPanel('p', conversationBinding('h', 'sid'), { kind: 'files', hostId: 'h', sessionCode: 'old' })
    mount()
    expect(readPanel('p')?.content).toEqual({ kind: 'files', hostId: 'h', sessionCode: 'code' })
    expect(screen.getByRole('button', { name: label() })).toHaveAttribute('aria-pressed', 'true')
  })
})
