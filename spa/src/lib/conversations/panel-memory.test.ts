import { beforeEach, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { clearAllPanels, conversationBinding, openPanel, readPanel, rebindPanel, setPanelScroll, useCloseStaleFilesPanel } from './panel-memory'

const PANE = 'pane-1'
const A = conversationBinding('h', 'a')
const B = conversationBinding('h', 'b')
const files = { kind: 'files', hostId: 'h', sessionCode: 's', tmuxInstance: 'i' } as const

describe('rebindPanel', () => {
  beforeEach(() => clearAllPanels())

  it('keeps a files panel under the new binding, drops back, keeps scroll', () => {
    openPanel(PANE, A, { kind: 'changes' })
    openPanel(PANE, A, files, { keepBack: true })
    setPanelScroll(PANE, 40)
    rebindPanel(PANE, B)
    expect(readPanel(PANE)).toMatchObject({ binding: B, content: files, scrollTop: 40 })
    expect(readPanel(PANE)?.back).toBeUndefined()
  })

  it.each([
    ['changes', { kind: 'changes' } as const],
    ['chain', { kind: 'chain', turnId: 't', firstStepId: 's' } as const],
    ['output', { kind: 'output', turnId: 't', stepId: 's' } as const],
  ])('closes a %s panel on a different binding', (_n, content) => {
    openPanel(PANE, A, content)
    rebindPanel(PANE, B)
    expect(readPanel(PANE)).toBeUndefined()
  })

  it('does nothing when the binding is the same or nothing is open', () => {
    rebindPanel(PANE, B)
    expect(readPanel(PANE)).toBeUndefined()
    openPanel(PANE, A, { kind: 'changes' })
    rebindPanel(PANE, A)
    expect(readPanel(PANE)?.content.kind).toBe('changes')
  })

  it('a shell-only binding to a conversation binding keeps the files panel', () => {
    const shell = conversationBinding('h', null)
    openPanel(PANE, shell, files)
    rebindPanel(PANE, conversationBinding('h', 's'))
    expect(readPanel(PANE)?.content).toEqual(files)
  })
})

describe('useCloseStaleFilesPanel: a tree to go back to', () => {
  beforeEach(() => clearAllPanels())

  it('takes the first generation known, and is dropped by the next one; the panel on top stays', () => {
    openPanel(PANE, A, { ...files, tmuxInstance: '' })
    openPanel(PANE, A, { kind: 'changes' }, { keepBack: true })
    setPanelScroll(PANE, 40)
    const { rerender } = renderHook(({ i }) => useCloseStaleFilesPanel(PANE, A, 'h', 's', i), { initialProps: { i: '' } })
    expect(readPanel(PANE)?.back).toEqual({ ...files, tmuxInstance: '' })
    rerender({ i: 'i' })
    expect(readPanel(PANE)).toEqual({ binding: A, content: { kind: 'changes' }, back: files, scrollTop: 40 })
    rerender({ i: 'j' })
    expect(readPanel(PANE)).toEqual({ binding: A, content: { kind: 'changes' }, back: undefined, scrollTop: 40 })
  })
})
