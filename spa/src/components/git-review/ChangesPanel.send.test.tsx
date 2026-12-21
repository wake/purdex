import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { GitFile, GitStatus } from '../../lib/git-review/api'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { bindAdapter, clearAllAdapters, type DeckAdapter } from '../../lib/conversations/deck-adapter'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { draftKey } from '../../lib/conversations/draft-memory'
import { clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'
import type { SendOutcome, SendPort } from '../../lib/conversations/send'
import type { Capabilities } from '../../lib/conversations/types'
import { FakeLockManager, navigatorWithLocks } from '../../lib/storage/__tests__/fake-web-locks'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { ChangesPanel } from './ChangesPanel'

const gitStatus = vi.hoisted(() => vi.fn())
const gitFile = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: gitFile }))
vi.mock('../editor/monaco-lazy', () => ({ DiffEditor: () => <div data-testid="monaco-diff" /> }))

const t = (k: string, p?: Record<string, string | number>) => useI18nStore.getState().t(k, p)
const S = 's', PANE = 'p'
const KEY = draftKey(PANE, 'h', S)
const f = (path: string): GitFile => ({ path, status: 'modified', added: 1, removed: 0 })
const status = (): GitStatus => ({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'abcdef0123456789', files: [f('a.go')], truncated: false })
const CAPS = { send: 'prompt' } as Capabilities
const st = () => useReviewCommentsStore.getState()

let submits: Array<{ text: string; answer: (o: SendOutcome) => void }>
function bind(canSend = true) {
  const port: SendPort = { interrupt: async () => ({ kind: 'accepted' }), submit: (text) => new Promise<SendOutcome>((answer) => { submits.push({ text, answer }) }) }
  const adapter: DeckAdapter = { kind: 'terminal', canSend: () => canSend, recall: false, port: () => port, upload: null }
  bindAdapter(KEY, adapter)
  return adapter
}
function saved(line: number, lineText: string, body = 'fix') {
  const id = st().open(S, 'a.go', line, lineText); st().setDraft(S, id, body); st().save(S, id); return id
}
const mount = (capabilities: Capabilities | undefined = CAPS) => render(<ChangesPanel paneKey={PANE} binding={conversationBinding('h', S)} visible status="idle" turns={[]} capabilities={capabilities} />)
const button = () => screen.queryByRole('button', { name: t('changes.comment.send', { n: 1 }) })

beforeEach(() => {
  cleanup(); clearAllChanges(); clearAllAdapters(); clearAllSendQueues(); submits = []
  gitStatus.mockReset().mockResolvedValue(status()); gitFile.mockReset().mockReturnValue(new Promise(() => {}))
  localStorage.clear(); useReviewCommentsStore.setState({ byConversation: {} })
  vi.stubGlobal('navigator', navigatorWithLocks(new FakeLockManager()))
})
afterEach(async () => {
  // a send still waiting for its answer would keep the module's one-send-per-conversation rule closed for the next test
  await act(async () => { submits.forEach((x) => x.answer({ kind: 'handed', mode: 'fill' })); await new Promise((r) => setTimeout(r, 0)) })
  vi.unstubAllGlobals()
})

describe('the send button', () => {
  it('names how many wait, sits left of refresh, and is not there when none waits (an open card does not count)', async () => {
    bind()
    st().open(S, 'a.go', 9, 'x')
    mount()
    await screen.findByText('feat')
    expect(button()).toBeNull()
    act(() => { saved(1, 'a') })
    const b = await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) })
    expect(b).toBeEnabled()
    expect(b.className).toContain('text-accent')
    const refresh = screen.getByRole('button', { name: t('changes.refresh') })
    expect(b.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('is disabled when no adapter is bound to the pane, or the conversation cannot take a message', async () => {
    saved(1, 'a')
    mount()
    expect(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) })).toBeDisabled()
    cleanup(); bind(false)
    mount()
    expect(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) })).toBeDisabled()
  })

  it('is disabled while the input\'s queue holds a message in its undo window or being sent, and again when it is done', async () => {
    const adapter = bind()
    saved(1, 'a')
    const q = sendQueueFor(KEY, adapter.port)
    mount()
    await screen.findByText('feat')
    expect(button()).toBeEnabled()
    act(() => { q.enqueue('hello', { draft: 'hello', chips: [] }) })
    expect(button()).toBeDisabled()
    act(() => { q.entries().forEach((e) => q.dismiss(e.id)) })
    await waitFor(() => expect(button()).toBeEnabled())
  })

  it('does not make a queue just to look: none is held for a pane that never sent', async () => {
    bind(); saved(1, 'a')
    mount()
    await screen.findByText('feat')
    const { hasSendQueue } = await import('../../lib/conversations/send-queue')
    expect(hasSendQueue(KEY)).toBe(false)
  })

  it('sends, shows a spinner and stays disabled meanwhile, and says nothing when it went through', async () => {
    bind(); saved(1, 'a')
    mount()
    fireEvent.click(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) }))
    await waitFor(() => expect(submits).toHaveLength(1))
    expect(submits[0].text).toContain('a.go:1')
    const busy = screen.getByRole('button', { name: t('changes.comment.sending') })
    expect(busy).toBeDisabled()
    await act(async () => { submits[0].answer({ kind: 'handed', mode: 'fill' }); await Promise.resolve() })
    await waitFor(() => expect(screen.queryByRole('button', { name: /send/i })).toBeNull()) // none left to send
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a worker (another adapter kind) sends the same way', async () => {
    const port: SendPort = { interrupt: async () => ({ kind: 'accepted' }), submit: (text) => new Promise<SendOutcome>((answer) => { submits.push({ text, answer }) }) }
    bindAdapter(KEY, { kind: 'worker', canSend: () => true, recall: true, port: () => port, upload: null })
    saved(1, 'a')
    mount({ send: 'execution' } as Capabilities)
    fireEvent.click(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) }))
    await waitFor(() => expect(submits).toHaveLength(1))
  })

  it('numbers the open file by where its lines are now, and the others as they were saved', async () => {
    bind()
    saved(1, 'three') // the line moved to 3
    gitFile.mockResolvedValue({ path: 'a.go', kind: 'text', original: 'o', modified: 'one\ntwo\nthree' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /a\.go/ }))
    await screen.findByTestId('monaco-diff')
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.send', { n: 1 }) }))
    await waitFor(() => expect(submits).toHaveLength(1))
    expect(submits[0].text).toContain('a.go:3')
  })

  it.each([
    ['busy', { kind: 'busy' } as SendOutcome, 'changes.comment.not_sent_busy'],
    ['storage', { kind: 'rejected', status: 0, code: 'storage' } as SendOutcome, 'changes.comment.not_sent_storage'],
  ])('says in plain words when the send could not start (%s)', async (_n, outcome, key) => {
    bind(); saved(1, 'a')
    mount()
    fireEvent.click(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) }))
    await waitFor(() => expect(submits).toHaveLength(1))
    await act(async () => { submits[0].answer(outcome); await Promise.resolve() })
    expect(await screen.findByText(t(key))).toBeInTheDocument()
  })

  it('the message stays until the next send', async () => {
    bind(); saved(1, 'a')
    mount()
    fireEvent.click(await screen.findByRole('button', { name: t('changes.comment.send', { n: 1 }) }))
    await waitFor(() => expect(submits).toHaveLength(1))
    await act(async () => { submits[0].answer({ kind: 'unknown' }); await Promise.resolve() })
    expect(await screen.findByText(t('deck.send.unknown'))).toBeInTheDocument()
    cleanup(); mount()
    expect(await screen.findByText(t('deck.send.unknown'))).toBeInTheDocument()
  })
})
