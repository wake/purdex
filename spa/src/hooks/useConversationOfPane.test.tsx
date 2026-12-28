import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useConversationOfPane } from './useConversationOfPane'
import { useConversationStore } from '../stores/useConversationStore'
import type { TmuxSessionContent } from '../types/tab'

const prov = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../lib/host-api', () => ({ fetchSessionProvenance: prov.fetch }))

const acquire = vi.fn()
const releases: Array<ReturnType<typeof vi.fn>> = []

const pane = (over: Partial<TmuxSessionContent> = {}): TmuxSessionContent => ({
  kind: 'tmux-session', hostId: 'h1', sessionCode: 'dev001', mode: 'terminal', cachedName: 'dev', tmuxInstance: 'i', ...over,
})
const withSession = (id: string): Partial<TmuxSessionContent> =>
  ({ rebuild: { agent: { type: 'cc', sessionId: id } } } as unknown as Partial<TmuxSessionContent>)
const answer = (over: Record<string, unknown> = {}) => ({ found: true, agentType: 'cc', sessionId: 'sid-1', ...over })
const settle = async () => { await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }) }

beforeEach(() => {
  prov.fetch.mockReset().mockImplementation(async () => answer())
  acquire.mockReset()
  releases.length = 0
  acquire.mockImplementation(() => { const r = vi.fn(); releases.push(r); return r })
  useConversationStore.setState({ byKey: {}, acquire } as never)
})

describe('useConversationOfPane', () => {
  it('holds nothing when disabled, for a terminated pane, or for a pane that is not a session', async () => {
    for (const [content, enabled] of [[pane(), false], [pane({ terminated: 'session-closed' }), true], [{ kind: 'dashboard' } as never, true], [null, true]] as const) {
      const { result } = renderHook(() => useConversationOfPane(content, enabled))
      await settle()
      expect(result.current).toEqual({ state: 'off' })
    }
    expect(prov.fetch).not.toHaveBeenCalled()
    expect(acquire).not.toHaveBeenCalled()
  })

  it('resolves the session id from the provenance, then holds the conversation', async () => {
    const { result } = renderHook(() => useConversationOfPane(pane(), true))
    expect(result.current).toEqual({ state: 'resolving' })
    await settle()
    expect(prov.fetch.mock.calls[0].slice(0, 2)).toEqual(['h1', 'dev001'])
    expect(acquire).toHaveBeenCalledWith('h1', 'sid-1')
    expect(result.current).toMatchObject({ state: 'ready', hostId: 'h1', sessionId: 'sid-1' })
  })

  it.each([
    ['nothing found', answer({ found: false, sessionId: '' })],
    ['another agent', answer({ agentType: 'codex' })],
    ['no session id', answer({ sessionId: '' })],
  ])('%s → no_session, and nothing is held', async (_n, a) => {
    prov.fetch.mockImplementation(async () => a)
    const { result } = renderHook(() => useConversationOfPane(pane(), true))
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
    expect(acquire).not.toHaveBeenCalled()
  })

  it('an unreadable provenance is unreachable, and retry asks again', async () => {
    prov.fetch.mockRejectedValueOnce(new Error('down'))
    const { result } = renderHook(() => useConversationOfPane(pane(), true))
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'unreachable' })
    act(() => (result.current as { retry: () => void }).retry())
    await settle()
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
  })

  it('reads the provenance again when the pane’s agent reports another session, and lets the old one go', async () => {
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(withSession('sid-1')) } })
    await settle()
    expect(acquire).toHaveBeenCalledWith('h1', 'sid-1')
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-2' }))
    rerender({ c: pane(withSession('sid-2')) })
    // while the new one is being asked for, the old id is not held
    expect(releases[0]).toHaveBeenCalled()
    expect(result.current).toEqual({ state: 'resolving' })
    await settle()
    expect(acquire).toHaveBeenLastCalledWith('h1', 'sid-2')
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-2' })
  })

  it('asks again when a resumed run reports in: a resume keeps the session id, so only the run id moves', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    // asked while the resume command is still starting Claude Code: the daemon has no run for the pane yet
    prov.fetch.mockImplementation(async () => ({ found: false, agentType: '', sessionId: '' }))
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
    prov.fetch.mockImplementation(async () => answer())
    rerender({ c: pane(run('f-new')) })
    await settle()
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
  })

  it('a new run of the same session reads the provenance again without letting the shown conversation go', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    let answerLater!: (a: unknown) => void
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    prov.fetch.mockImplementation(() => new Promise((resolve) => { answerLater = resolve }))
    rerender({ c: pane(run('f-new')) })
    await settle()
    // the question is out and not answered yet: the pane still shows the conversation it had
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    expect(releases[0]).not.toHaveBeenCalled()
    await act(async () => { answerLater(answer()) })
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    expect(acquire).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['says there is none (the daemon timed out, or Claude Code is not up yet)', () => Promise.resolve({ found: false })],
    ['fails', () => Promise.reject(new Error('down'))],
  ])('a shown conversation stays when the read for a new run %s', async (_name, reply) => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    prov.fetch.mockImplementation(reply)
    rerender({ c: pane(run('f-new')) })
    await settle()
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    expect(releases[0]).not.toHaveBeenCalled()
  })

  it('the read for a new run does not move the pane to another conversation: a second Claude in the tmux session may be the one answered', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-sibling' }))
    rerender({ c: pane(run('f-new')) })
    await settle()
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    expect(releases[0]).not.toHaveBeenCalled()
    expect(acquire).toHaveBeenCalledTimes(1)
  })

  it('a pane switched off and on again takes the new answer, "none" included: only a read within one run of the pane keeps the old one', async () => {
    const { result, rerender } = renderHook(({ on }) => useConversationOfPane(pane(withSession('sid-1')), on), { initialProps: { on: true } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    rerender({ on: false })
    await settle()
    prov.fetch.mockImplementation(async () => ({ found: false, agentType: '', sessionId: '' }))
    rerender({ on: true })
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
  })

  it('the read for a new run corrects a conversation that is not the one the pane reports', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-sibling' }))
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-sibling' })
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-1' }))
    rerender({ c: pane(run('f-new')) })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
  })

  it('switched off and on, a run that moves before the first answer still takes the new answer', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    const { result, rerender } = renderHook(({ c, on }) => useConversationOfPane(c, on), { initialProps: { c: pane(run('f-old')), on: true } })
    await settle()
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-1' })
    rerender({ c: pane(run('f-old')), on: false })
    await settle()
    prov.fetch.mockImplementation(() => new Promise(() => {}))
    rerender({ c: pane(run('f-old')), on: true })
    await settle()
    prov.fetch.mockImplementation(async () => ({ found: false, agentType: '', sessionId: '' }))
    rerender({ c: pane(run('f-new')), on: true })
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
  })

  it('the read for a new run does not attach another Claude of the tmux session to a pane that has no conversation yet', async () => {
    const run = (frameId: string): Partial<TmuxSessionContent> =>
      ({ rebuild: { agent: { type: 'cc', sessionId: 'sid-1', frameId } } } as unknown as Partial<TmuxSessionContent>)
    prov.fetch.mockImplementation(async () => ({ found: false, agentType: '', sessionId: '' }))
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(run('f-old')) } })
    await settle()
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-sibling' }))
    rerender({ c: pane(run('f-new')) })
    await settle()
    expect(prov.fetch).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'no_session' })
    expect(acquire).not.toHaveBeenCalled()
  })

  it('an answer that arrives after the question changed is ignored', async () => {
    let first!: (v: unknown) => void
    prov.fetch.mockImplementationOnce(() => new Promise((r) => { first = r }))
    const { result, rerender } = renderHook(({ c }) => useConversationOfPane(c, true), { initialProps: { c: pane(withSession('a')) } })
    prov.fetch.mockImplementation(async () => answer({ sessionId: 'sid-new' }))
    rerender({ c: pane(withSession('b')) })
    await settle()
    first(answer({ sessionId: 'sid-old' }))
    await settle()
    expect(acquire).not.toHaveBeenCalledWith('h1', 'sid-old')
    expect(result.current).toMatchObject({ state: 'ready', sessionId: 'sid-new' })
  })

  it('unmounting lets the conversation go', async () => {
    const { unmount } = renderHook(() => useConversationOfPane(pane(), true))
    await settle()
    unmount()
    expect(releases[0]).toHaveBeenCalledTimes(1)
  })

  it('the conversation API saying it is unreadable shows through', async () => {
    const { result } = renderHook(() => useConversationOfPane(pane(), true))
    await settle()
    act(() => useConversationStore.setState({
      byKey: { ['h1\u0000sid-1']: { doc: {} as never, status: 'unreadable', reason: 'not_found', paging: false, subagents: {} } },
    }))
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'not_found' })
    act(() => useConversationStore.setState({
      byKey: { ['h1\u0000sid-1']: { doc: {} as never, status: 'unreadable', reason: 'provider_unsupported', paging: false, subagents: {} } },
    }))
    expect(result.current).toMatchObject({ state: 'unreadable', reason: 'provider_unsupported' })
  })
})
