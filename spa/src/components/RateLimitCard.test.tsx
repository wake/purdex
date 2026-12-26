import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react'
import { RateLimitCard } from './RateLimitCard'
import { useAgentStore, type NormalizedEvent } from '../stores/useAgentStore'
import { useAccountsStore } from '../stores/useAccountsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { useRebuildStore } from '../stores/useRebuildStore'
import { useI18nStore } from '../stores/useI18nStore'
import type { Account } from '../lib/accounts-api'
import type { QuotaReading } from '../lib/quota/quota'
import type { PaneRebuildRecord } from '../types/tab'

const api = vi.hoisted(() => ({ conversationAccount: vi.fn() }))
const restart = vi.hoisted(() => ({ restartOnAccount: vi.fn() }))
const shown = vi.hoisted(() => ({ value: [] as QuotaReading[] }))
vi.mock('../lib/accounts-api', async (orig) => ({ ...(await orig<typeof import('../lib/accounts-api')>()), conversationAccount: api.conversationAccount }))
vi.mock('../lib/rebuild/restart-on-account', () => restart)
vi.mock('../hooks/useShownQuota', () => ({ useShownQuota: () => shown.value }))

const H = 'h1', CODE = 'dev001', KEY = `${H}:${CODE}`
const acct = (id: string, email: string, over: Partial<Account> = {}): Account => ({ id, provider: 'claude', email, logged_in: true, selected: false, ...over })
const A = acct('a1', 'account-a@example.com'), B = acct('b1', 'account-b@example.com')
const failure = (over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  agent_type: 'cc', status: 'error', raw_event_name: 'PdxStopFailure', broadcast_ts: 1, detail: { error: 'rate_limit' }, ...over,
})
const setEvent = (e: NormalizedEvent | null) => act(() => {
  useAgentStore.setState(e ? { lastEvents: { [KEY]: e }, statuses: { [KEY]: e.status as 'error' } } : { lastEvents: {}, statuses: {} })
})
const setCaps = (caps: string[]) => useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: caps } } } as unknown as ReturnType<typeof useNexHostStore.getState>['byHost'])
const load = vi.fn(async () => {})
const record = (over: Partial<PaneRebuildRecord> = {}, sessionId: string | undefined = 'S1'): PaneRebuildRecord => ({
  sessionName: 'dev', tmuxInstance: 'i1', capturedAt: 1, cwd: '/w', agent: { type: 'cc', sessionId, updatedAt: 1 }, ...over,
})
const BINDING = { hostId: H, sessionCode: CODE, tmuxInstance: 'i1' }
const card = (rec: PaneRebuildRecord | undefined) => <RateLimitCard hostId={H} sessionCode={CODE} tmuxInstance="i1" record={rec} tabId="t1" paneId="p1" />
const mount = (...rec: [PaneRebuildRecord?]) => render(card(rec.length ? rec[0] : record())) // mount(undefined) is a pane with no record

beforeEach(() => {
  cleanup()
  load.mockClear()
  api.conversationAccount.mockReset().mockResolvedValue({ provider: 'claude', id: 'a1' })
  restart.restartOnAccount.mockReset().mockResolvedValue({})
  shown.value = []
  setCaps(['accounts.v1', 'accounts.session.v1'])
  useAccountsStore.setState({ byHost: { [H]: { accounts: [A, B], duplicate: null } }, load })
  useRebuildStore.setState({ operations: {} })
  useAgentStore.setState({ lastEvents: {}, statuses: {} })
  useI18nStore.setState({ locale: 'en' } as never)
})
afterEach(cleanup)

describe('RateLimitCard when it shows', () => {
  it('shows for a rate_limit PdxStopFailure and the old StopFailure name', () => {
    setEvent(failure())
    mount()
    expect(screen.getByTestId('rate-limit-card')).toBeTruthy()
    setEvent(failure({ raw_event_name: 'StopFailure' }))
    expect(screen.getByTestId('rate-limit-card')).toBeTruthy()
  })
  it('does not show for another error, another status, or no event; it goes with the next event', () => {
    setEvent(failure({ detail: { error: 'server_error' } }))
    mount()
    expect(screen.queryByTestId('rate-limit-card')).toBeNull()
    setEvent(failure({ status: 'running' }))
    expect(screen.queryByTestId('rate-limit-card')).toBeNull()
    setEvent(failure())
    expect(screen.getByTestId('rate-limit-card')).toBeTruthy()
    setEvent(failure({ raw_event_name: 'PdxUserPromptSubmit', status: 'running', detail: {} }))
    expect(screen.queryByTestId('rate-limit-card')).toBeNull()
    setEvent(null)
    expect(screen.queryByTestId('rate-limit-card')).toBeNull()
  })
})

describe('RateLimitCard reset time', () => {
  const reading = (resets_at?: number): QuotaReading => ({ provider: 'claude', account_id: 'a1', state: 'ok', balances: [], windows: [{ kind: '5h', percent_used: 100, resets_at }] })
  it('writes the reset time of the tightest window when there is one', () => {
    shown.value = [reading(Date.now() + (3 * 3600 + 120) * 1000)]
    setEvent(failure())
    mount()
    expect(screen.getByTestId('rate-limit-card').textContent).toMatch(/3h\d\dm/)
  })
  it('writes none without a reading or after the reset', () => {
    setEvent(failure())
    mount()
    expect(screen.getByTestId('rate-limit-card').textContent).not.toMatch(/\dm/)
    cleanup()
    shown.value = [reading(Date.now() - 60_000)]
    mount()
    expect(screen.getByTestId('rate-limit-card').textContent).not.toMatch(/\dm/)
  })
})

describe('RateLimitCard button', () => {
  const button = () => screen.queryByTestId('rate-limit-restart')
  it('is there with the capability, a cc agent and another logged-in account of the same provider', async () => {
    setEvent(failure())
    mount()
    await waitFor(() => expect(button()).not.toBeNull())
  })
  it('is not there without accounts.session.v1, without accounts.v1, or for another agent', async () => {
    setEvent(failure())
    setCaps(['accounts.v1'])
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
    cleanup(); setCaps(['accounts.session.v1'])
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
    cleanup(); setCaps(['accounts.v1', 'accounts.session.v1']); setEvent(failure({ agent_type: 'opencode' }))
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
  })
  it('is not there when only the current account is left, or the others are logged out', async () => {
    setEvent(failure())
    useAccountsStore.setState({ byHost: { [H]: { accounts: [A, acct('b1', 'account-b@example.com', { logged_in: false }), acct('c1', 'x@example.com', { provider: 'codex' })], duplicate: null } } })
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
  })
  it('is not there without the conversation to resume: no session id, or no resume command', async () => {
    setEvent(failure())
    for (const rec of [record({ agent: { type: 'cc', updatedAt: 1 } }), record({ agent: { type: 'no-template', sessionId: 'S1', updatedAt: 1 } }), record({ agent: undefined }), undefined]) {
      cleanup()
      mount(rec)
      await act(async () => {})
      expect(button()).toBeNull()
    }
  })
  it('is not there when asking for the current account failed: the one at its limit could be offered', async () => {
    api.conversationAccount.mockRejectedValue(new Error('500'))
    setEvent(failure())
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
  })
  it('lists every logged-in account of the provider when the current one is unknown', async () => {
    api.conversationAccount.mockResolvedValue(null)
    setEvent(failure())
    mount()
    await waitFor(() => expect(button()).not.toBeNull())
    fireEvent.click(button()!)
    expect(screen.getAllByTestId('rate-limit-account').map((e) => e.textContent)).toEqual(['account-a@example.com', 'account-b@example.com'])
  })
  it('has no button while the accounts load or fail to', async () => {
    useAccountsStore.setState({ byHost: {} })
    setEvent(failure())
    mount()
    await act(async () => {})
    expect(button()).toBeNull()
  })
  it('loads the accounts when it appears, and not for a host without accounts.v1', async () => {
    useAccountsStore.setState({ byHost: {} })
    setEvent(failure())
    mount()
    expect(load).toHaveBeenCalledWith(H)
    cleanup(); load.mockClear(); setCaps(['accounts.session.v1'])
    mount()
    expect(load).not.toHaveBeenCalled()
  })
})

describe('RateLimitCard restart', () => {
  async function open() {
    setEvent(failure())
    mount()
    await waitFor(() => expect(screen.queryByTestId('rate-limit-restart')).not.toBeNull())
    fireEvent.click(screen.getByTestId('rate-limit-restart'))
  }
  it('opens the list without the current account, even with one left, and starts nothing by itself', async () => {
    await open()
    expect(screen.getAllByTestId('rate-limit-account').map((e) => e.textContent)).toEqual(['account-b@example.com'])
    expect(restart.restartOnAccount).not.toHaveBeenCalled()
  })
  it('restarts on the chosen account', async () => {
    await open()
    fireEvent.click(screen.getByTestId('rate-limit-account'))
    expect(restart.restartOnAccount).toHaveBeenCalledWith(H, 't1', 'p1', CODE, { provider: 'claude', id: 'b1' })
  })
  it('disables the button while a rebuild of the pane runs, and says so when it failed', async () => {
    await open()
    act(() => useRebuildStore.setState({ operations: { p1: { status: 'running', binding: { ...BINDING, sessionCode: 'other' } } } as never }))
    expect((screen.getByTestId('rate-limit-restart') as HTMLButtonElement).disabled).toBe(false) // another binding's operation is not this one's
    act(() => useRebuildStore.setState({ operations: { p1: { status: 'running', binding: BINDING } } as never }))
    expect((screen.getByTestId('rate-limit-restart') as HTMLButtonElement).disabled).toBe(true)
    act(() => useRebuildStore.setState({ operations: { p1: { status: 'done', binding: BINDING, report: { steps: { create: { status: 'failed' }, resume: { status: 'skipped' }, repoint: { status: 'skipped' } } } } } as never }))
    expect((screen.getByTestId('rate-limit-restart') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('rate-limit-failed')).toBeTruthy()
  })
  it('never writes an email to the console', async () => {
    const log = vi.spyOn(console, 'log'), warn = vi.spyOn(console, 'warn'), error = vi.spyOn(console, 'error')
    await open()
    fireEvent.click(screen.getByTestId('rate-limit-account'))
    expect(JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain('example.com')
  })
})

describe('RateLimitCard on another conversation', () => {
  it("forgets the last conversation's account while it asks about the new one", async () => {
    let answer: (v: { provider: string; id: string } | null) => void = () => {}
    setEvent(failure())
    const view = mount()
    await waitFor(() => expect(screen.getByTestId('rate-limit-restart')).toBeTruthy())
    api.conversationAccount.mockReset().mockReturnValue(new Promise((r) => { answer = r }))
    view.rerender(card(record({}, 'S2')))
    expect(screen.queryByTestId('rate-limit-restart')).toBeNull()
    await act(async () => answer({ provider: 'claude', id: 'b1' }))
    fireEvent.click(screen.getByTestId('rate-limit-restart'))
    expect(screen.getAllByTestId('rate-limit-account').map((b) => b.textContent)).toEqual(['account-a@example.com'])
  })
})
