import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPresence } from './start'
import type { IpcMainLike } from './ipc'
import type { PowerMonitorLike } from './sampler'

const TOKEN = 'tok-WIRING-secret'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pdx-presence-'))
  const prefsPath = join(dir, 'app-prefs.json')
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
  const ipcMain: IpcMainLike = { handle: (c, f) => { handlers.set(c, f) } }
  const pmListeners = new Map<string, () => void>()
  const powerMonitor = {
    getSystemIdleTime: () => 0,
    getSystemIdleState: () => 'active' as const,
    on: (ev: string, cb: () => void) => { pmListeners.set(ev, cb) },
    removeListener: (ev: string) => { pmListeners.delete(ev) },
  } as unknown as PowerMonitorLike
  const puts: Array<Record<string, unknown>> = []
  const fetchFn = vi.fn(async (url: string, init: { body?: string }) => {
    if (url.endsWith('/api/info')) return { ok: true, status: 200, json: async () => ({ capabilities: ['push.presence.v2'] }) }
    puts.push(JSON.parse(init.body ?? '{}') as Record<string, unknown>)
    return { ok: true, status: 204, json: async () => ({}) }
  })
  const owned: string[][] = []
  const logs: string[] = []
  const removed: unknown[][] = []
  const h = startPresence({
    prefsPath,
    ipcMain,
    powerMonitor,
    fetch: fetchFn,
    broadcastOwned: (ids) => owned.push(ids),
    onHostRemoved: (...args) => removed.push([...args, h.hostAccess(args[0])]),
    logger: { warn: (m) => logs.push(m) },
    now: () => Date.now(),
  })
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
  return { dir, prefsPath, h, call, pmListeners, puts, owned, logs, removed, fetchFn }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('startPresence', () => {
  it('hands hosts over through IPC, sends v2 with a persisted install id, broadcasts ownership', async () => {
    const s = setup()
    try {
      expect(s.call('presence:set-hosts', { rev: 1, hosts: [{ hostId: 'h1', baseUrl: 'http://100.64.0.2:7860', token: TOKEN }] })).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.puts).toHaveLength(1)
      const id = JSON.parse(readFileSync(s.prefsPath, 'utf8')).installId as string
      expect(s.puts[0].client_id).toBe(`mac:${id}`)
      expect(s.puts[0]).toMatchObject({ v: 2, away_after_ms: 300_000 })
      expect(s.owned).toEqual([['h1']])
      expect(s.call('presence:get-owned')).toEqual(['h1'])
      // the token is memory-only: nothing on disk carries it
      expect(readFileSync(s.prefsPath, 'utf8')).not.toContain(TOKEN)
    } finally {
      s.h.stop()
      rmSync(s.dir, { recursive: true, force: true })
    }
  })
  it('a lock event from the sampler forces a send', async () => {
    const s = setup()
    try {
      s.call('presence:set-hosts', { rev: 1, hosts: [{ hostId: 'h1', baseUrl: 'http://h:1', token: null }] })
      await vi.advanceTimersByTimeAsync(0)
      const n = s.puts.length
      s.pmListeners.get('lock-screen')!()
      await vi.advanceTimersByTimeAsync(0)
      expect(s.puts).toHaveLength(n + 1)
      expect(s.puts.at(-1)).toMatchObject({ locked: true })
    } finally {
      s.h.stop()
      rmSync(s.dir, { recursive: true, force: true })
    }
  })
  it('changing the away minutes persists, forces a send, and the next body carries it', async () => {
    const s = setup()
    try {
      s.call('presence:set-hosts', { rev: 1, hosts: [{ hostId: 'h1', baseUrl: 'http://h:1', token: null }] })
      await vi.advanceTimersByTimeAsync(0)
      const n = s.puts.length
      expect(s.call('presence:set-away-minutes', 15)).toBe(15)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.puts).toHaveLength(n + 1)
      expect(s.puts.at(-1)?.away_after_ms).toBe(900_000)
      expect(JSON.parse(readFileSync(s.prefsPath, 'utf8')).presenceAwayMinutes).toBe(15)
    } finally {
      s.h.stop()
      rmSync(s.dir, { recursive: true, force: true })
    }
  })
  it('stop() ends sampling and reporting', async () => {
    const s = setup()
    try {
      s.call('presence:set-hosts', { rev: 1, hosts: [{ hostId: 'h1', baseUrl: 'http://h:1', token: null }] })
      await vi.advanceTimersByTimeAsync(0)
      s.h.stop()
      const n = s.fetchFn.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(s.fetchFn.mock.calls.length).toBe(n)
      expect(s.pmListeners.size).toBe(0)
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('hostAccess follows the list the reporter accepted', () => {
    const s = setup()
    const host = (hostId: string, baseUrl: string, token: string | null) => ({ hostId, baseUrl, token })
    const hand = (rev: number, ...hosts: ReturnType<typeof host>[]) => s.call('presence:set-hosts', { rev, hosts })
    try {
      expect(s.h.hostAccess('h1')).toBeUndefined() // no list yet
      hand(5, host('h1', 'http://a:1', TOKEN), host('h2', 'https://b:2', null))
      expect(s.h.hostAccess('h1')).toEqual({ origin: 'http://a:1', token: TOKEN })
      expect(s.h.hostAccess('h2')).toEqual({ origin: 'https://b:2', token: null })
      expect(s.h.hostAccess('nope')).toBeNull()

      hand(4, host('h1', 'http://old:1', 'old')) // ignored: older rev
      expect(s.h.hostAccess('h1')).toEqual({ origin: 'http://a:1', token: TOKEN })
      expect(s.h.hostAccess('h2')).not.toBeNull()

      hand(5, host('h1', 'http://c:3', TOKEN)) // a second window, same rev: the later one wins
      expect(s.h.hostAccess('h1')).toEqual({ origin: 'http://c:3', token: TOKEN })

      hand(6, host('h1', 'http://c:3', 'tok-new'))
      expect(s.h.hostAccess('h1')).toEqual({ origin: 'http://c:3', token: 'tok-new' })

      hand(7)
      expect(s.h.hostAccess('h1')).toBeNull()
    } finally {
      s.h.stop()
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('tells of each host an accepted list no longer has, by id alone and once it is gone', () => {
    const s = setup()
    const hand = (rev: number, ...ids: string[]) => s.call('presence:set-hosts', { rev, hosts: ids.map((hostId) => ({ hostId, baseUrl: 'http://a:1', token: TOKEN })) })
    try {
      hand(5, 'h1', 'h2', 'h3')
      expect(s.removed).toEqual([])
      hand(6, 'h1', 'h3')
      expect(s.removed).toEqual([['h2', null]])
      hand(5, 'h1') // ignored: older rev
      hand(7, 'h1', 'h2', 'h3')
      expect(s.removed).toHaveLength(1)
      hand(8, 'other') // the whole list replaced
      expect(s.removed.slice(1)).toEqual([['h1', null], ['h2', null], ['h3', null]])
    } finally {
      s.h.stop()
      rmSync(s.dir, { recursive: true, force: true })
    }
  })
})
