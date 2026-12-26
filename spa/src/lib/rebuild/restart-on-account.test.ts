import { describe, it, expect, vi, beforeEach } from 'vitest'
import { restartOnAccount } from './restart-on-account'
import { retryResume } from './engine'
import { useRebuildStore } from '../../stores/useRebuildStore'
import { useHostStore } from '../../stores/useHostStore'
import { useTabStore } from '../../stores/useTabStore'
import { emptyHostConfigEntry, useHostConfigStore } from '../../stores/useHostConfigStore'
import type { Tab } from '../../types/tab'

const account = { provider: 'claude', id: 'b1' }
const log: string[] = []
let routes: (method: string, path: string, body: Record<string, unknown>) => Response

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('http://127.0.0.1:7860', '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(init.body as string) : {}
    log.push(`${method} ${path}${body.account ? ` account=${body.account}` : ''}${body.conversation ? ` conversation=${body.conversation}` : ''}`)
    return routes(method, path, body)
  }))
}
const created = () => new Response(JSON.stringify({ code: 'new1', name: 'dev', cwd: '/w', mode: 'terminal', tmux_instance: '222:2000' }), { status: 201 })

function boundCode(): string {
  const layout = useTabStore.getState().tabs.t1.layout
  if (layout.type !== 'leaf' || layout.pane.content.kind !== 'tmux-session') throw new Error('leaf')
  return layout.pane.content.sessionCode
}

beforeEach(() => {
  log.length = 0
  useRebuildStore.setState({ operations: {}, lockedBy: null })
  useHostConfigStore.setState({ byHost: { h1: emptyHostConfigEntry('ready') } })
  useHostStore.setState({
    hosts: { h1: { id: 'h1', name: 'h1', ip: '127.0.0.1', port: 7860, token: null, order: 0 } },
    hostOrder: ['h1'], activeHostId: 'h1', runtime: { h1: { status: 'connected', attachReady: true } },
  })
  const tab: Tab = {
    id: 't1', pinned: false, locked: false, createdAt: 0,
    layout: { type: 'leaf' as const, pane: { id: 'p1', content: {
      kind: 'tmux-session' as const, hostId: 'h1', sessionCode: 'old111', mode: 'terminal' as const,
      cachedName: 'dev', tmuxInstance: '111:1000',
      rebuild: { sessionName: 'dev', tmuxInstance: '111:1000', capturedAt: 1, cwd: '/w', agent: { type: 'cc', sessionId: 'S1', updatedAt: 1 } },
    } } },
  }
  useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1' })
  routes = (method, path) => {
    if (method === 'POST' && path === '/api/sessions') return created()
    if (method === 'GET' && path === '/api/sessions/new1') return new Response(JSON.stringify({ code: 'new1', name: 'dev', cwd: '/w', mode: 'terminal', tmux_instance: '222:2000' }))
    if (method === 'DELETE') return new Response(null, { status: 204 })
    return new Response(null, { status: 200 })
  }
  stubFetch()
})

describe('restartOnAccount', () => {
  it('creates on the account, ends the old session, then resumes and re-binds; the selection is never touched', async () => {
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(log.slice(0, 2)).toEqual(['POST /api/sessions account=claude/b1', 'DELETE /api/sessions/old111'])
    expect(log.some((l) => l.includes('/send-keys'))).toBe(true)
    expect(log.findIndex((l) => l.includes('/send-keys'))).toBeGreaterThan(1)
    expect(log.every((l) => !l.includes('conversation='))).toBe(true)
    expect(log.some((l) => l.includes('/api/accounts'))).toBe(false)
    expect(report.steps.create.status).toBe('ok')
    expect(boundCode()).toBe('new1')
  })

  it('ends the old session only on the daemon it created on: a host re-pointed meanwhile gets nothing', async () => {
    routes = (method, path) => {
      if (method === 'POST' && path === '/api/sessions') {
        useHostStore.setState((st) => ({ hosts: { h1: { ...st.hosts.h1, ip: '10.0.0.9' } } }))
        return created()
      }
      return new Response(null, { status: 204 })
    }
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(log.some((l) => l.includes('10.0.0.9'))).toBe(false)
    expect(report.steps.create.status).toBe('failed')
  })

  it('names the new session in the report when it could not be removed either', async () => {
    routes = (method, path) => {
      if (method === 'POST' && path === '/api/sessions') return created()
      return new Response(null, { status: 500 })
    }
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(report.steps.create.status).toBe('failed')
    expect(JSON.stringify(report.steps.create)).toContain('new1')
  })

  it('keeps the old session when the create fails', async () => {
    routes = (method, path) => (method === 'POST' && path === '/api/sessions' ? new Response('{}', { status: 409 }) : new Response(null, { status: 204 }))
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(log.some((l) => l.startsWith('DELETE'))).toBe(false)
    expect(report.steps.create.status).toBe('failed')
    expect(boundCode()).toBe('old111')
  })

  it('removes the new session when the old one cannot be ended, and reports a create failure', async () => {
    routes = (method, path) => {
      if (method === 'POST') return created()
      if (method === 'DELETE' && path === '/api/sessions/old111') return new Response('{}', { status: 500 })
      return new Response(null, { status: 204 })
    }
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(log).toContain('DELETE /api/sessions/new1')
    expect(report.steps.create.status).toBe('failed')
    expect(log.some((l) => l.includes('/send-keys'))).toBe(false)
    expect(boundCode()).toBe('old111')
  })

  it('re-binds to the new session even when the pane was marked terminated mid-way (the old session just went)', async () => {
    const base = routes
    routes = (method, path, body) => {
      if (method === 'DELETE' && path === '/api/sessions/old111') {
        useTabStore.setState((st) => {
          const tab = st.tabs.t1
          if (tab.layout.type !== 'leaf' || tab.layout.pane.content.kind !== 'tmux-session') throw new Error('leaf')
          const pane = { ...tab.layout.pane, content: { ...tab.layout.pane.content, terminated: 'session-closed' as const } }
          return { tabs: { t1: { ...tab, layout: { type: 'leaf' as const, pane } } } }
        })
      }
      return base(method, path, body)
    }
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(report.steps.repoint.status).toBe('ok')
    expect(boundCode()).toBe('new1')
  })

  it('a resume that fails leaves the pane on its report; retrying the resume sends it to the new session and re-binds', async () => {
    const base = routes
    let sendFails = true
    routes = (method, path, body) => (method === 'POST' && path.endsWith('/send-keys') && sendFails ? new Response(null, { status: 500 }) : base(method, path, body))
    const report = await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(report.steps.resume.status).toBe('failed')
    expect(report.created?.code).toBe('new1')
    expect(boundCode()).toBe('old111') // the terminated pane shows this report and its retry (TerminatedPane → RebuildActionSet)
    sendFails = false
    log.length = 0
    const retried = await retryResume('p1')
    expect(log.some((l) => l === 'POST /api/sessions/new1/send-keys')).toBe(true)
    expect(log.some((l) => l.startsWith('POST /api/sessions '))).toBe(false)
    expect(retried?.steps.repoint.status).toBe('ok')
    expect(boundCode()).toBe('new1')
  })

  it('needs no component: the report lands in the rebuild store', async () => {
    await restartOnAccount('h1', 't1', 'p1', 'old111', account)
    expect(useRebuildStore.getState().operations.p1?.status).toBe('done')
  })
})
