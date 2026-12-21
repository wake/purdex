import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitWorktree } from '../../lib/git-review/api'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { clearAllPanels, closePanel, conversationBinding, openPanel, readPanel } from '../../lib/conversations/panel-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { SessionPanelSplit } from '../deck/SessionPanelSplit'
import { WorktreeMenu } from './WorktreeMenu'

const wtMock = vi.hoisted(() => vi.fn())
const statusMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitWorktrees: wtMock, fetchGitStatus: statusMock, fetchGitFile: vi.fn() }))

const t = (k: string) => useI18nStore.getState().t(k)
const wt = (o: Partial<GitWorktree>): GitWorktree => ({ path: '/w/x', branch: 'x', current: false, locked: false, changed: 0, ...o })
const trigger = () => screen.getByRole('button', { name: 'feat' })

type Call = { signal?: AbortSignal; ok: (l: GitWorktree[]) => void; fail: (e: unknown) => void }
let calls: Call[]
beforeEach(() => {
  cleanup(); clearAllChanges(); clearAllPanels(); wtMock.mockReset(); statusMock.mockReset(); calls = []
  wtMock.mockImplementation((_h: string, _s: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ signal, ok, fail } as Call) }))
})

describe('WorktreeMenu', () => {
  it('asks nothing until opened, and once on each opening', async () => {
    render(<WorktreeMenu hostId="h" sessionId="s" label="feat" />)
    expect(wtMock).not.toHaveBeenCalled()
    fireEvent.click(trigger())
    expect(wtMock).toHaveBeenCalledTimes(1)
    await act(async () => calls[0].ok([wt({})]))
    fireEvent.click(trigger())
    fireEvent.click(trigger())
    expect(wtMock).toHaveBeenCalledTimes(2)
  })

  it('draws branch or folder name (detached), the count (not when null), the current one checked, the lock', async () => {
    render(<WorktreeMenu hostId="h" sessionId="s" label="feat" />)
    fireEvent.click(trigger())
    await act(async () => calls[0].ok([
      wt({ path: '/w/main', branch: 'main', current: true, changed: 3 }),
      wt({ path: '/w/detached-dir', branch: '', changed: null }),
      wt({ path: '/w/locked', branch: 'lk', locked: true, changed: 0 }),
    ]))
    const items = screen.getAllByRole('menuitemradio')
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])
    expect(items[0]).toHaveTextContent('main3')
    expect(items[1]).toHaveTextContent(/^detached-dir$/)
    expect(items[2].querySelector(`[aria-label="${t('changes.locked')}"]`)).not.toBeNull()
  })

  it('an answer after closing, or after the conversation changed, is dropped', async () => {
    const { rerender } = render(<WorktreeMenu hostId="h" sessionId="s" label="feat" />)
    fireEvent.click(trigger())
    fireEvent.click(trigger())
    expect(calls[0].signal?.aborted).toBe(true)
    await act(async () => calls[0].ok([wt({})]))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(trigger())
    rerender(<WorktreeMenu hostId="h" sessionId="s2" label="feat" />)
    expect(calls[1].signal?.aborted).toBe(true)
    await act(async () => calls[1].ok([wt({})]))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('a failure is one sentence', async () => {
    render(<WorktreeMenu hostId="h" sessionId="s" label="feat" />)
    fireEvent.click(trigger())
    await act(async () => calls[0].fail(new ConversationApiError(503, 'busy')))
    expect(screen.getByText(t('changes.error.busy'))).toBeInTheDocument()
  })

  it('aborts the request on unmount', () => {
    const { unmount } = render(<WorktreeMenu hostId="h" sessionId="s" label="feat" />)
    fireEvent.click(trigger())
    unmount()
    expect(calls[0].signal?.aborted).toBe(true)
  })
})

describe.each([[1200, 'docked'], [500, 'overlay']])('Esc in a %i px pane (%s)', (width, mode) => {
  it('closes the list first and the panel on the next Esc', async () => {
    const B = conversationBinding('h', 's')
    statusMock.mockResolvedValue({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'r', files: [], truncated: false })
    openPanel('p', B, { kind: 'changes' })
    render(<SessionPanelSplit paneKey="p" binding={B} turns={[]} active visible status="idle" widthOverride={width}><div /></SessionPanelSplit>)
    expect(screen.getByTestId('session-split').dataset.mode).toBe(mode)
    fireEvent.click(await screen.findByRole('button', { name: 'feat' }))
    await act(async () => calls[0].ok([wt({ current: true })]))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(readPanel('p')).toBeDefined()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(readPanel('p')).toBeUndefined()
    closePanel('p')
  })
})
