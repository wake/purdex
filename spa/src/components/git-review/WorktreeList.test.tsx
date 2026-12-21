import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitWorktree } from '../../lib/git-review/api'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { ChangesPanel } from './ChangesPanel'

const wtMock = vi.hoisted(() => vi.fn())
const statusMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitWorktrees: wtMock, fetchGitStatus: statusMock, fetchGitFile: vi.fn() }))

const t = (k: string) => useI18nStore.getState().t(k)
const wt = (o: Partial<GitWorktree>): GitWorktree => ({ path: '/w/x', branch: 'x', current: false, locked: false, changed: 0, ...o })
const trigger = () => screen.getByRole('button', { name: 'feat' })
const list = () => screen.queryByRole('list', { name: t('changes.worktrees') })
const panel = (sid = 's', visible = true) => <ChangesPanel paneKey="p" binding={conversationBinding('h', sid)} visible={visible} status="idle" turns={[]} capabilities={undefined} />

type Call = { signal?: AbortSignal; ok: (l: GitWorktree[]) => void; fail: (e: unknown) => void }
let calls: Call[]
beforeEach(() => {
  cleanup(); clearAllChanges(); wtMock.mockReset(); statusMock.mockReset(); calls = []
  statusMock.mockResolvedValue({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'r', files: [], truncated: false })
  wtMock.mockImplementation((_h: string, _s: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ signal, ok, fail } as Call) }))
})
const open = async () => {
  const r = render(panel())
  await screen.findByRole('button', { name: 'feat' })
  expect(wtMock).not.toHaveBeenCalled()
  fireEvent.click(trigger())
  return r
}

describe('the worktree list', () => {
  it('asks nothing until opened, and once on each opening', async () => {
    await open()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
    expect(wtMock).toHaveBeenCalledTimes(1)
    await act(async () => calls[0].ok([wt({})]))
    fireEvent.click(trigger())
    expect(trigger()).toHaveAttribute('aria-expanded', 'false')
    expect(list()).toBeNull()
    fireEvent.click(trigger())
    expect(wtMock).toHaveBeenCalledTimes(2)
  })

  it('says it is loading, then draws branch or folder name, count (not when null), current, lock; nothing in it can be activated', async () => {
    await open()
    expect(screen.getByText(t('deck.loading'))).toBeInTheDocument()
    await act(async () => calls[0].ok([
      wt({ path: '/w/main', branch: 'main', current: true, changed: 3 }),
      wt({ path: '/w/detached-dir', branch: '', changed: null }),
      wt({ path: '/w/locked', branch: 'lk', locked: true }),
    ]))
    expect(screen.queryByText(t('deck.loading'))).toBeNull()
    const rows = [...list()!.querySelectorAll('li')]
    expect(rows.map((r) => r.textContent)).toEqual(['main3', 'detached-dir', 'lk0'])
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual(['true', null, null])
    expect(rows[2].querySelector(`[aria-label="${t('changes.locked')}"]`)).not.toBeNull()
    expect(rows.map((r) => r.title)).toEqual(['main\n/w/main', '/w/detached-dir', 'lk\n/w/locked'])
    expect(list()!.querySelector('button, [role^=menuitem]')).toBeNull()
  })

  it('closing cancels the request, and its late answer is dropped', async () => {
    await open()
    fireEvent.click(trigger())
    expect(calls[0].signal?.aborted).toBe(true)
    await act(async () => calls[0].ok([wt({})]))
    expect(list()).toBeNull()
  })

  it('another conversation asks again and never shows the first one\'s answer', async () => {
    const { rerender } = await open()
    await act(async () => { rerender(panel('s2')) })
    expect(calls[0].signal?.aborted).toBe(true)
    await act(async () => calls[0].ok([wt({ branch: 'old' })]))
    expect(screen.queryByText('old')).toBeNull()
  })

  it('a tab in the background cancels the request; in front again, the open list asks once more', async () => {
    const { rerender } = await open()
    rerender(panel('s', false))
    expect(calls[0].signal?.aborted).toBe(true)
    expect(calls).toHaveLength(1)
    rerender(panel())
    expect(calls).toHaveLength(2)
    await act(async () => calls[1].ok([wt({ branch: 'new' })]))
    expect(screen.getByText('new')).toBeInTheDocument()
  })

  it('a failure is one sentence', async () => {
    await open()
    await act(async () => calls[0].fail(new ConversationApiError(503, 'busy')))
    expect(screen.getByText(t('changes.error.busy'))).toBeInTheDocument()
  })

  it('a long branch name is readable in full on the trigger', async () => {
    await open()
    expect(trigger()).toHaveAttribute('title', 'feat')
  })
})
