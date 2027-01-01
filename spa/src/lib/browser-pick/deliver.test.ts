import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTabStore } from '../../stores/useTabStore'
import { createTab, type PaneContent, type Tab } from '../../types/tab'
import { deliverPicked } from './deliver'
import { useUndoToast } from '../../stores/useUndoToast'
import type { PickTarget } from './targets'

const h = vi.hoisted(() => ({ targets: [] as PickTarget[], insert: vi.fn(), activate: vi.fn(), copy: vi.fn() }))
vi.mock('../copy-text', () => ({ copyText: h.copy }))
vi.mock('./targets', () => ({
  pickTargets: () => h.targets,
  conversationAt: (tabId: string, paneId: string) => h.targets.find((x) => x.tabId === tabId && x.paneId === paneId)?.conversation,
}))
vi.mock('../conversations/pane-composer', () => ({ insertIntoPane: h.insert }))
vi.mock('../open-session-tab', () => ({ activateTabPane: h.activate }))
vi.mock('../host-look', () => ({ hostLookOf: (ref: string) => ref, hostLabel: (ref: string) => ref }))

const element = { tag: 'b', selector: 'b', name: '', text: 'Hi', width: 1, height: 1, outline: [], truncated: false }
const t = (key: string) => key
const target = (paneId: string, over: Partial<PickTarget> = {}): PickTarget => ({ tabId: `t-${paneId}`, paneId, conversation: 'c1', label: paneId, sameTab: true, ...over })
const menu = vi.fn<(...a: unknown[]) => Promise<string | null>>()
const source = (content: PaneContent) => {
  const tab: Tab = { ...createTab(content), id: 't', layout: { type: 'leaf', pane: { id: 'b', content } } }
  useTabStore.setState({ tabs: { t: tab }, tabOrder: ['t'] })
}
const deliver = (page = 'https://a.example/', hostId?: string) => deliverPicked('b', { page, hostId, element }, t)

beforeEach(() => {
  vi.clearAllMocks()
  menu.mockResolvedValue(null)
  h.targets = []
  h.copy.mockReset().mockResolvedValue(undefined)
  useUndoToast.setState({ toast: null, notice: null, queued: [] })
  window.electronAPI = { browserViewPickTarget: menu } as never
  source({ kind: 'browser', url: 'https://a.example/' })
})
afterEach(() => { delete window.electronAPI })

describe('deliverPicked', () => {
  it('goes straight to the one conversation beside the page, and shows it', async () => {
    h.targets = [target('p1'), target('p2', { sameTab: false })]
    await deliver()
    expect(menu).not.toHaveBeenCalled()
    expect(h.insert.mock.calls).toEqual([['p1', expect.stringContaining('> 文字：Hi'), expect.any(Function), expect.any(Function)]])
    expect(h.activate.mock.calls).toEqual([['t-p1', 'p1']])
  })

  it.each([
    ['two are beside it', [target('p1'), target('p2')]],
    ['they are in other tabs', [target('p1', { sameTab: false }), target('p2', { sameTab: false })]],
  ])('asks when %s', async (_when, targets) => {
    h.targets = targets
    menu.mockResolvedValue('p2')
    await deliver()
    expect(menu.mock.calls).toEqual([['b', [{ id: 'p1', label: 'p1' }, { id: 'p2', label: 'p2' }], { label: 'browser.pick_copy', text: h.insert.mock.calls[0][1] }]])
    expect(h.insert.mock.calls[0][0]).toBe('p2')
    expect(h.activate.mock.calls).toEqual([['t-p2', 'p2']])
  })

  it('is meant for that conversation only, while the text waits for an input', async () => {
    h.targets = [target('p1', { sameTab: false })]
    menu.mockResolvedValue('p1')
    await deliver()
    const stillMeant = h.insert.mock.calls[0][2]
    expect(stillMeant()).toBe(true)
    h.targets = [target('p1', { conversation: 'c2' })]
    expect(stillMeant()).toBe(false)
  })

  it('offers the copy alone when there is no conversation', async () => {
    await deliver()
    expect(menu.mock.calls[0][1]).toEqual([])
    expect(h.insert).not.toHaveBeenCalled()
  })

  const notice = () => useUndoToast.getState().notice

  it.each([
    ['the menu is closed, or its Copy was chosen', () => null],
    ['the page is closed by then', () => { useTabStore.setState({ tabs: {}, tabOrder: [] }); return 'p1' }],
    ['the pane shows something else by then', () => { source({ kind: 'dashboard' }); return 'p1' }],
    ['the pane is on another host by then', () => { source({ kind: 'browser', url: 'http://localhost/', hostId: 'h2' }); return 'p1' }],
  ])('does nothing when %s', async (_when, answer) => {
    h.targets = [target('p1', { sameTab: false })]
    menu.mockImplementation(async () => answer())
    await deliver()
    expect(h.insert).not.toHaveBeenCalled()
    expect(h.activate).not.toHaveBeenCalled()
    expect(notice()).toBeNull()
  })

  it.each([
    ['the conversation is gone by then', () => { h.targets = []; return 'p1' }],
    ['the pane shows another conversation by then', () => { h.targets = [target('p1', { sameTab: false, conversation: 'c2' })]; return 'p1' }],
  ])('says the element was not added when %s', async (_when, answer) => {
    h.targets = [target('p1', { sameTab: false })]
    menu.mockImplementation(async () => answer())
    await deliver()
    expect(h.insert).not.toHaveBeenCalled()
    expect(h.activate).not.toHaveBeenCalled()
    expect([notice()?.message, notice()?.actionLabel]).toEqual(['browser.pick_lost', 'browser.pick_copy'])
  })

  it('says so when the input turns out not to take it, and copies only when asked, again if that fails', async () => {
    h.targets = [target('p1')]
    await deliver()
    expect(notice()).toBeNull()
    const [, text, , lost] = h.insert.mock.calls[0]
    lost()
    expect(notice()?.message).toBe('browser.pick_lost')
    expect(h.copy).not.toHaveBeenCalled()
    h.copy.mockRejectedValueOnce(new Error('denied'))
    const press = () => { const { action } = notice()!; useUndoToast.getState().dismissNotice(); action!() }
    press()
    await vi.waitFor(() => expect(notice()?.message).toBe('browser.pick_lost'))
    press()
    expect(h.copy.mock.calls).toEqual([[text], [text]])
    await Promise.resolve()
    expect(notice()).toBeNull()
  })

  it('does nothing, and does not throw, in an App without the menu', async () => {
    window.electronAPI = {} as never
    h.targets = [target('p1', { sameTab: false })]
    await deliver()
    expect(h.insert).not.toHaveBeenCalled()
  })

  it.each([
    ['https://a.example/', undefined, 'https://a.example/\n'],
    ['http://localhost:3000/', undefined, 'http://localhost:3000/（執行 App 的這台 Mac 的 localhost）\n'],
    ['http://localhost:3000/', 'mlab', 'http://localhost:3000/（mlab 的 localhost）\n'],
  ])('says whose localhost %s on host %s is', async (page, hostId, line) => {
    source({ kind: 'browser', url: page, ...(hostId && { hostId }) })
    h.targets = [target('p1')]
    await deliver(page, hostId)
    expect(h.insert.mock.calls[0][1]).toContain(`> 頁面：${line}`)
  })
})
