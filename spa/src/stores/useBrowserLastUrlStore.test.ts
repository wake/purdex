import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useBrowserLastUrlStore, lastUrlFor, installBrowserLastUrlCleanup } from './useBrowserLastUrlStore'
import { useTabStore } from './useTabStore'
import { createTab } from '../types/tab'
import { STORAGE_KEYS } from '../lib/storage'
import { getPrimaryPane, collectLeaves } from '../lib/pane-tree'

/** The cleanup looks once the write that caused it has finished (a microtask later). */
const settle = () => Promise.resolve()

const A = 'https://a.example/'
const LAST = 'https://a.example/later'

beforeEach(() => {
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  useBrowserLastUrlStore.setState({ byPane: {} })
})

const record = (paneId: string, from: string, url: string) => useBrowserLastUrlStore.getState().record(paneId, from, url)

describe('lastUrlFor', () => {
  it('is the content url when nothing is recorded', () => {
    expect(lastUrlFor('p1', A)).toBe(A)
  })

  it('is the last url only while the content url is the one it was recorded for', () => {
    record('p1', A, LAST)
    expect(lastUrlFor('p1', A)).toBe(LAST)
    expect(lastUrlFor('p1', 'https://b.example/')).toBe('https://b.example/')
  })
})

describe('record', () => {
  it('drops the old record instead of storing a url too long for localStorage', () => {
    record('p1', A, LAST)
    record('p1', A, A.padEnd(8192, 'x'))
    expect(lastUrlFor('p1', A)).toHaveLength(8192)
    record('p1', A, A.padEnd(8193, 'x'))
    expect(useBrowserLastUrlStore.getState().byPane).toEqual({})
  })

  it('writes nothing when nothing changes', () => {
    record('p1', A, LAST)
    const before = useBrowserLastUrlStore.getState()
    record('p1', A, LAST)
    expect(useBrowserLastUrlStore.getState()).toBe(before)
  })
})

describe('persistence', () => {
  it('is device-local under its own key and survives a reload', async () => {
    record('p1', A, LAST)
    const raw = localStorage.getItem(STORAGE_KEYS.BROWSER_LAST_URL) as string
    expect(JSON.parse(raw).state).toEqual({ byPane: { p1: { from: A, url: LAST } } })
    useBrowserLastUrlStore.setState({ byPane: {} })
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_URL, raw)
    await useBrowserLastUrlStore.persist.rehydrate()
    expect(lastUrlFor('p1', A)).toBe(LAST)
  })

  it('drops damaged records instead of throwing', async () => {
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_URL, JSON.stringify({
      state: { byPane: { a: 5, b: null, c: { from: A }, d: { from: 1, url: A }, f: { from: A, url: '' }, h: { from: A, url: 'https:' }, g: { from: A, url: A.padEnd(8193, 'x') }, e: { from: A, url: LAST } } }, version: 0,
    }))
    await useBrowserLastUrlStore.persist.rehydrate()
    expect(useBrowserLastUrlStore.getState().byPane).toEqual({ e: { from: A, url: LAST } })
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_URL, '{"state":{"byPane":7},"version":0}')
    await useBrowserLastUrlStore.persist.rehydrate()
    expect(useBrowserLastUrlStore.getState().byPane).toEqual({})
  })

  it('re-reads the key when another window changed it', async () => {
    const raw = JSON.stringify({ state: { byPane: { p9: { from: A, url: LAST } } }, version: 0 })
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_URL, raw)
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.BROWSER_LAST_URL, newValue: raw, storageArea: localStorage }))
    await vi.waitFor(() => expect(lastUrlFor('p9', A)).toBe(LAST))
  })
})

describe('cleanup', () => {
  const openSplit = () => {
    installBrowserLastUrlCleanup()
    const tab = createTab({ kind: 'browser', url: A })
    useTabStore.getState().addTab(tab)
    const first = getPrimaryPane(tab.layout).id
    useTabStore.getState().splitPane(tab.id, first, 'h', { kind: 'browser', url: A })
    const panes = collectLeaves(useTabStore.getState().tabs[tab.id].layout).map((p) => p.id)
    for (const paneId of panes) record(paneId, A, LAST)
    return { tab, panes }
  }

  it('drops the record of a pane that was closed, keeps the rest', async () => {
    const { tab, panes } = openSplit()
    useTabStore.getState().closePane(tab.id, panes[1])
    await settle()
    expect(Object.keys(useBrowserLastUrlStore.getState().byPane)).toEqual([panes[0]])
  })

  it('drops the record of a pane that became a New Tab, which keeps its id', async () => {
    const { tab, panes } = openSplit()
    useTabStore.getState().setPaneContent(tab.id, panes[0], { kind: 'new-tab' })
    await settle()
    expect(Object.keys(useBrowserLastUrlStore.getState().byPane)).toEqual([panes[1]])
  })

  it('drops the records of a tab that was closed', async () => {
    const { tab } = openSplit()
    useTabStore.getState().closeTab(tab.id)
    await settle()
    expect(useBrowserLastUrlStore.getState().byPane).toEqual({})
  })

  it('does not wipe the records while the tab store has not hydrated yet', async () => {
    const hydrated = vi.spyOn(useTabStore.persist, 'hasHydrated').mockReturnValue(false)
    try {
      installBrowserLastUrlCleanup()
      record('p1', A, LAST)
      useTabStore.setState({ tabs: {}, tabOrder: ['x'] })
      await settle()
      expect(Object.keys(useBrowserLastUrlStore.getState().byPane)).toHaveLength(1)
    } finally {
      hydrated.mockRestore()
    }
  })

  it('settles against the tab world hydration produced', async () => {
    let finish: (() => void) | undefined
    const onFinish = vi.spyOn(useTabStore.persist, 'onFinishHydration').mockImplementation((cb) => {
      finish = () => cb(useTabStore.getState())
      return () => {}
    })
    try {
      installBrowserLastUrlCleanup()
      record('p1', A, LAST)
      finish!()
      await settle()
      expect(useBrowserLastUrlStore.getState().byPane).toEqual({})
    } finally {
      onFinish.mockRestore()
    }
  })
})

describe('a host pane', () => {
  it('is kept apart by host: another host, or none, starts at the content url', () => {
    useBrowserLastUrlStore.getState().record('p1', A, LAST, 'h1')
    expect(lastUrlFor('p1', A, 'h1')).toBe(LAST)
    expect(lastUrlFor('p1', A, 'h2')).toBe(A)
    expect(lastUrlFor('p1', A)).toBe(A)
  })

  it('a change of host alone is written', () => {
    useBrowserLastUrlStore.getState().record('p1', A, LAST, 'h1')
    useBrowserLastUrlStore.getState().record('p1', A, LAST, 'h2')
    expect(lastUrlFor('p1', A, 'h2')).toBe(LAST)
  })

  it('a record without a host has no hostId key, and an old record still serves a general pane', () => {
    record('p1', A, LAST)
    expect(Object.hasOwn(useBrowserLastUrlStore.getState().byPane.p1, 'hostId')).toBe(false)
    expect(lastUrlFor('p1', A)).toBe(LAST)
    expect(lastUrlFor('p1', A, 'h1')).toBe(A)
  })

  it('survives a reload, and a record with a bad hostId is dropped, not read as a general pane\'s', async () => {
    const at = (hostId: unknown) => ({ from: A, url: LAST, hostId })
    localStorage.setItem(STORAGE_KEYS.BROWSER_LAST_URL, JSON.stringify({
      state: { byPane: { ok: at('h1'), empty: at(''), colon: at('name:abc'), num: at(7), nul: at(null) } }, version: 0,
    }))
    await useBrowserLastUrlStore.persist.rehydrate()
    expect(useBrowserLastUrlStore.getState().byPane).toEqual({ ok: at('h1') })
  })
})
