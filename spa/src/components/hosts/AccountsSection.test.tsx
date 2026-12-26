import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'

const api = vi.hoisted(() => ({ listAccounts: vi.fn(), createAccount: vi.fn(), selectAccount: vi.fn(), deleteAccount: vi.fn() }))
vi.mock('../../lib/accounts-api', () => api)
const openSessionTab = vi.hoisted(() => vi.fn())
vi.mock('../../lib/open-session-tab', () => ({ openSessionTab }))

import { AccountsSection } from './AccountsSection'
import { useHostStore } from '../../stores/useHostStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useSessionStore } from '../../stores/useSessionStore'
import { useAccountsStore } from '../../stores/useAccountsStore'
import { useI18nStore } from '../../stores/useI18nStore'

const H = 'h1'
const A = (o: Record<string, unknown>) => ({ logged_in: true, selected: false, ...o })
// Interleaved on purpose: the screen keeps the API's order inside each group.
const LIST = [
  A({ id: 'x2', provider: 'codex', email: 'z@x.io' }),
  A({ id: 'default', provider: 'claude' }),
  A({ id: 'c3', provider: 'claude', email: 'b@x.io', selected: true, plan: 'max' }),
  A({ id: 'c2', provider: 'claude', logged_in: false }),
  A({ id: 'c4', provider: 'claude', email: 'a@x.io' }),
  A({ id: 'default', provider: 'codex', selected: true }),
]
const rows = (g: string) => within(screen.getByTestId(`accounts-group-${g}`)).getAllByTestId(/^accounts-row-/).map((e) => e.getAttribute('data-testid'))

beforeEach(() => {
  vi.restoreAllMocks()
  Object.values(api).forEach((f) => f.mockReset())
  openSessionTab.mockReset()
  api.listAccounts.mockResolvedValue({ kind: 'ok', accounts: LIST })
  useI18nStore.getState().setLocale('zh-TW')
  useAccountsStore.setState({ byHost: {} })
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '1.2.3.4', port: 7860, order: 0 } },
    hostOrder: [H], runtime: { [H]: { status: 'connected' } },
  })
  useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['accounts.v1'] } } } as never)
})
const show = async () => {
  const v = render(<AccountsSection hostId={H} />)
  await screen.findByTestId('accounts-group-claude')
  return v
}

describe('AccountsSection', () => {
  it.each([
    ['without accounts.v1', '此主機的 daemon 還不支援帳號。', () => useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: [] } } } as never)],
    ['offline', '主機未連線', () => useHostStore.setState({ runtime: { [H]: { status: 'disconnected' } } } as never)],
  ])('%s says so and asks for nothing', (_, words, cut) => {
    cut()
    render(<AccountsSection hostId={H} />)
    expect(screen.getByText(words)).toBeTruthy()
    expect(api.listAccounts).not.toHaveBeenCalled()
  })

  it('keeps the API order inside each group, Claude then Codex', async () => {
    await show()
    expect(rows('claude')).toEqual(['accounts-row-claude-default', 'accounts-row-claude-c3', 'accounts-row-claude-c2', 'accounts-row-claude-c4'])
    expect(rows('codex')).toEqual(['accounts-row-codex-x2', 'accounts-row-codex-default'])
  })

  it('names rows by email, system default, or not signed in, the plan after the email; marks only the selected row', async () => {
    await show()
    expect(screen.getByTestId('accounts-row-claude-default').textContent).toContain('系統預設')
    expect(screen.getByTestId('accounts-row-claude-c3').textContent).toBe('b@x.iomax')
    expect(screen.getByTestId('accounts-row-claude-c2').textContent).toContain('未登入')
    const marked = screen.getAllByTestId(/^accounts-row-/).filter((e) => e.getAttribute('data-selected') === 'true')
    expect(marked.map((e) => e.getAttribute('data-testid'))).toEqual(['accounts-row-claude-c3', 'accounts-row-codex-default'])
  })

  it('a click on a signed-in row selects it, and the list is read again', async () => {
    api.selectAccount.mockResolvedValue({ kind: 'ok' })
    await show()
    api.listAccounts.mockClear()
    fireEvent.click(screen.getByTestId('accounts-pick-claude-c4'))
    await waitFor(() => expect(api.selectAccount).toHaveBeenCalledWith(H, 'claude', 'c4'))
    await waitFor(() => expect(api.listAccounts).toHaveBeenCalled())
  })

  it('while one action in a group is on its way, the group takes no other', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let done!: (v: unknown) => void
    api.selectAccount.mockImplementation(() => new Promise((r) => { done = r }))
    await show()
    fireEvent.click(screen.getByTestId('accounts-pick-claude-c4'))
    fireEvent.click(screen.getByTestId('accounts-pick-claude-default'))
    fireEvent.click(screen.getByTestId('accounts-delete-claude-c4'))
    fireEvent.click(screen.getByTestId('accounts-add-claude'))
    expect(api.selectAccount).toHaveBeenCalledTimes(1)
    expect(api.deleteAccount).not.toHaveBeenCalled()
    expect(api.createAccount).not.toHaveBeenCalled()
    await act(async () => { done({ kind: 'ok' }) })
    await waitFor(() => expect((screen.getByTestId('accounts-pick-claude-default') as HTMLButtonElement).disabled).toBe(false))
  })

  it('a row that is not signed in cannot be picked', async () => {
    await show()
    fireEvent.click(screen.getByTestId('accounts-pick-claude-c2'))
    expect(api.selectAccount).not.toHaveBeenCalled()
  })

  it('a select that fails says why for not_logged_in and otherwise says to retry', async () => {
    await show()
    api.selectAccount.mockResolvedValue({ kind: 'error', status: 409, code: 'not_logged_in' })
    fireEvent.click(screen.getByTestId('accounts-pick-claude-c4'))
    expect(await screen.findByText('這個帳號還沒登入')).toBeTruthy()
    api.selectAccount.mockResolvedValue({ kind: 'error', status: 500, code: 'select_failed' })
    fireEvent.click(screen.getByTestId('accounts-pick-claude-c4'))
    expect(await screen.findByText('沒有成功，請再試一次')).toBeTruthy()
  })

  it('the default has no delete; delete asks first, does nothing when declined, and reads the list again after', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.deleteAccount.mockResolvedValue({ kind: 'ok' })
    await show()
    expect(screen.queryByTestId('accounts-delete-claude-default')).toBeNull()
    fireEvent.click(screen.getByTestId('accounts-delete-claude-c4'))
    expect(confirm).toHaveBeenCalled()
    expect(api.deleteAccount).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    api.listAccounts.mockClear()
    fireEvent.click(screen.getByTestId('accounts-delete-claude-c4'))
    await waitFor(() => expect(api.deleteAccount).toHaveBeenCalledWith(H, 'claude', 'c4'))
    await waitFor(() => expect(api.listAccounts).toHaveBeenCalled())
  })

  it('in_use shows the count under that row; busy has its own words', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await show()
    api.deleteAccount.mockResolvedValue({ kind: 'error', status: 409, code: 'in_use', sessions: 2 })
    fireEvent.click(screen.getByTestId('accounts-delete-claude-c4'))
    expect(await within(screen.getByTestId('accounts-row-claude-c4')).findByText('還有 2 個終端機在用這個帳號')).toBeTruthy()
    api.deleteAccount.mockResolvedValue({ kind: 'error', status: 503, code: 'busy' })
    fireEvent.click(screen.getByTestId('accounts-delete-claude-c4'))
    expect(await screen.findByText('主機正忙，請稍後再試')).toBeTruthy()
  })

  describe('add', () => {
    const SESSION = { code: 'abc', name: 'cc-abc', cwd: '/', mode: 'terminal' }
    const add = async () => {
      api.createAccount.mockResolvedValue({ kind: 'ok', account: A({ id: 'n', provider: 'claude', logged_in: false }), code: 'abc' })
      await show()
      fireEvent.click(screen.getByTestId('accounts-add-claude'))
    }
    const setSessions = (list: unknown[]) => useSessionStore.setState({ sessions: { [H]: list }, fetchHost: vi.fn(async () => {}) } as never)

    it.each([
      ['the page is left', (v: { unmount: () => void }) => v.unmount()],
      ['the host is re-pointed', () => useHostStore.setState({ hosts: { [H]: { id: H, name: 'mlab', ip: '9.9.9.9', port: 7860, order: 0 } } })],
    ])('when %s while it waits, it looks for nothing and opens nothing', async (_, leave) => {
      let done!: (v: unknown) => void
      api.createAccount.mockImplementation(() => new Promise((r) => { done = r }))
      setSessions([SESSION])
      const v = await show()
      fireEvent.click(screen.getByTestId('accounts-add-claude'))
      act(() => leave(v))
      await act(async () => { done({ kind: 'ok', account: A({ id: 'n', provider: 'claude', logged_in: false }), code: 'abc' }) })
      expect(useSessionStore.getState().fetchHost).not.toHaveBeenCalled()
      expect(openSessionTab).not.toHaveBeenCalled()
    })

    it('a session list that cannot be read counts as not found, twice, then the note', async () => {
      const fetchHost = vi.fn(async () => { throw new Error('500') })
      useSessionStore.setState({ sessions: {}, fetchHost } as never)
      await add()
      expect(await within(screen.getByTestId('accounts-group-claude')).findByText('登入分頁已建立，請到主機的 session 清單打開')).toBeTruthy()
      expect(fetchHost).toHaveBeenCalledTimes(2)
    })

    it.each([1, 2])('opens the login tab when fetch %i has the session, fetching no more', async (on) => {
      let n = 0
      const fetchHost = vi.fn(async () => { if (++n === on) useSessionStore.setState({ sessions: { [H]: [SESSION] } } as never) })
      useSessionStore.setState({ sessions: {}, fetchHost } as never)
      await add()
      await waitFor(() => expect(openSessionTab).toHaveBeenCalledWith(H, SESSION))
      expect(fetchHost).toHaveBeenCalledTimes(on)
    })

    it('shows the note and opens nothing when it is never found (also when a fetch wrote nothing)', async () => {
      setSessions([])
      await add()
      expect(await within(screen.getByTestId('accounts-group-claude')).findByText('登入分頁已建立，請到主機的 session 清單打開')).toBeTruthy()
      expect(openSessionTab).not.toHaveBeenCalled()
    })

    it('a failed create says to retry', async () => {
      setSessions([])
      api.createAccount.mockResolvedValue({ kind: 'error', status: 503, code: 'not_ready' })
      await show()
      fireEvent.click(screen.getByTestId('accounts-add-claude'))
      expect(await screen.findByText('沒有成功，請再試一次')).toBeTruthy()
      expect(openSessionTab).not.toHaveBeenCalled()
    })
  })

  describe('duplicate notice (survives leaving the page)', () => {
    it('shows one line without any name, marks the row, and comes back after unmount and mount', async () => {
      const v = await show()
      act(() => useAccountsStore.getState().noteChanged(H, '{"duplicate_of":"claude/c3"}'))
      expect(await within(screen.getByTestId('accounts-group-claude')).findByText('這個帳號已經有了')).toBeTruthy()
      expect(screen.getByTestId('accounts-row-claude-c3').getAttribute('data-duplicate')).toBe('true')
      expect(screen.getByTestId('accounts-group-claude').textContent).not.toContain('b@x.io已')
      v.unmount()
      render(<AccountsSection hostId={H} />)
      await screen.findByTestId('accounts-group-claude')
      expect(within(screen.getByTestId('accounts-group-claude')).getByText('這個帳號已經有了')).toBeTruthy()
      expect(screen.getByTestId('accounts-row-claude-c3').getAttribute('data-duplicate')).toBe('true')
    })

    it('one that arrives while the page is away is there on return', async () => {
      const v = await show()
      v.unmount()
      act(() => useAccountsStore.getState().noteChanged(H, '{"duplicate_of":"codex/x2"}'))
      render(<AccountsSection hostId={H} />)
      await screen.findByTestId('accounts-group-codex')
      expect(within(screen.getByTestId('accounts-group-codex')).getByText('這個帳號已經有了')).toBeTruthy()
      expect(screen.getByTestId('accounts-row-codex-x2').getAttribute('data-duplicate')).toBe('true')
    })

    it('a plain change keeps it; the next action in that group clears it', async () => {
      api.selectAccount.mockResolvedValue({ kind: 'ok' })
      await show()
      act(() => useAccountsStore.getState().noteChanged(H, '{"duplicate_of":"claude/c3"}'))
      act(() => useAccountsStore.getState().noteChanged(H, '{}'))
      expect(await screen.findByText('這個帳號已經有了')).toBeTruthy()
      fireEvent.click(screen.getByTestId('accounts-pick-claude-c4'))
      await waitFor(() => expect(screen.queryByText('這個帳號已經有了')).toBeNull())
      expect(screen.getByTestId('accounts-row-claude-c3').getAttribute('data-duplicate')).toBeNull()
    })
  })
})
