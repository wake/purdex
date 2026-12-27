// spa/src/lib/nex/worker-draft-prune.test.ts — #4143: a worker's draft goes when its host's list shows the worker ended.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from '@testing-library/react'
import { startWorkerDraftPrune } from './worker-draft-prune'
import { clearAllWorkerDrafts, readWorkerDraft, workerDraftKey, writeWorkerDraft } from './worker-draft-memory'
import { emptyListCache, type HostListPhase } from './execution-list-effects'
import type { ExecutionSummary } from './types'
import { useExecutionListStore } from '../../stores/useExecutionListStore'
import { executionKey, useExecutionStore } from '../../stores/useExecutionStore'
import { defaultExecutionState } from './event-reducer'

const row = (id: string, over: Partial<ExecutionSummary> = {}): ExecutionSummary =>
  ({ id, state: 'running', provider: 'claude', principal_id: 'p', cwd: '/w', mount_kind: 'dev', brief: '',
    labels: {}, created_at: 1, updated_at: 5, duration_ms: null, event_count: 0, observers: 0, archived: false, ...over }) as ExecutionSummary

const setList = (hostId: string, items: ExecutionSummary[], phase: HostListPhase = 'ready', complete = true) =>
  act(() => { useExecutionListStore.setState((s) => ({ byHost: { ...s.byHost, [hostId]: { ...emptyListCache(), phase, items, complete } } })) })

const draft = (h: string, e: string) => readWorkerDraft(workerDraftKey(h, e))
const seed = (h: string, e: string) => writeWorkerDraft(workerDraftKey(h, e), 'text')

let stop: (() => void) | null = null
const start = () => { stop = startWorkerDraftPrune() }

beforeEach(() => { clearAllWorkerDrafts(); useExecutionListStore.setState({ byHost: {} }); useExecutionStore.setState({ executions: {} }) })
afterEach(() => { stop?.(); stop = null })

describe('startWorkerDraftPrune', () => {
  it('1: drops an ended row\'s draft, keeps a live one\'s', () => {
    seed('h1', 'a'); seed('h1', 'b'); start()
    setList('h1', [row('a', { state: 'terminated' }), row('b')])
    expect(draft('h1', 'a')).toBeUndefined()
    expect(draft('h1', 'b')).toBe('text')
  })

  it('2: failed, rejected and archived rows are dropped', () => {
    for (const id of ['f', 'r', 'z']) seed('h1', id)
    start()
    setList('h1', [row('f', { state: 'failed' }), row('r', { state: 'rejected' }), row('z', { archived: true, state: 'terminated' })])
    for (const id of ['f', 'r', 'z']) expect(draft('h1', id)).toBeUndefined()
  })

  it('3: a row missing from a complete list keeps its draft', () => {
    seed('h1', 'new'); start()
    setList('h1', [row('other')], 'ready', true)
    expect(draft('h1', 'new')).toBe('text')
  })

  it('4: a list that is not ready is left alone', () => {
    seed('h1', 'a'); start()
    setList('h1', [row('a', { state: 'terminated' })], 'loading')
    expect(draft('h1', 'a')).toBe('text')
  })

  it('5: the same execution id on another host is untouched', () => {
    seed('h1', 'a'); seed('h2', 'a'); start()
    setList('h1', [row('a', { state: 'terminated' })])
    expect(draft('h1', 'a')).toBeUndefined()
    expect(draft('h2', 'a')).toBe('text')
  })

  it('6: checks once at start when the list is already ready', () => {
    seed('h1', 'a')
    setList('h1', [row('a', { state: 'terminated' })])
    start()
    expect(draft('h1', 'a')).toBeUndefined()
  })

  it('7: after stop nothing is touched', () => {
    seed('h1', 'a'); start(); stop!(); stop = null
    setList('h1', [row('a', { state: 'terminated' })])
    expect(draft('h1', 'a')).toBe('text')
  })

  it('8: an incomplete ready list still drops an ended row', () => {
    seed('h1', 'a'); start()
    setList('h1', [row('a', { state: 'terminated' })], 'ready', false)
    expect(draft('h1', 'a')).toBeUndefined()
  })

  it('9: a row going from live to terminated drops its draft on that change', () => {
    seed('h1', 'a'); start()
    setList('h1', [row('a')])
    expect(draft('h1', 'a')).toBe('text')
    setList('h1', [row('a', { state: 'terminated' })])
    expect(draft('h1', 'a')).toBeUndefined()
  })

  it('10: an errored list that kept earlier ended rows is left alone', () => {
    seed('h1', 'a'); start()
    setList('h1', [row('a', { state: 'terminated' })], 'error')
    expect(draft('h1', 'a')).toBe('text')
  })

  it('11: a pane whose live summary still says running keeps the draft; once it ends too, the list drops it', () => {
    seed('h1', 'a'); start()
    useExecutionStore.setState({ executions: { [executionKey('h1', 'a')]: { ...defaultExecutionState(), summary: row('a') } } })
    setList('h1', [row('a', { state: 'terminated' })])
    expect(draft('h1', 'a')).toBe('text')
    useExecutionStore.setState({ executions: { [executionKey('h1', 'a')]: { ...defaultExecutionState(), summary: row('a', { state: 'terminated' }) } } })
    setList('h1', [row('a', { state: 'terminated', updated_at: 6 })])
    expect(draft('h1', 'a')).toBeUndefined()
  })
})
