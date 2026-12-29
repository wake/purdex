// #4316: a host id is not an endpoint. A save queued for daemon A must not run against daemon B because the host's
// address changed while it waited. Every user of the queue, with the real store, queue and loader; only fetch is fake.
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CompactionSection } from '../components/hosts/CompactionSection'
import { RelaySection } from '../components/hosts/RelaySection'
import { useHostConfigCollection, type CollectionKind } from '../components/hosts/useHostConfigCollection'
import { ResumeTemplateSettings } from '../components/settings/ResumeTemplateSettings'
import { useHostConfigStore } from '../stores/useHostConfigStore'
import { useHostStore } from '../stores/useHostStore'
import type { HostProject } from './host-config-api'
import { startHostConfigLoader } from './host-config-loader'
import { fetchRelayPrompts, type RelayPrompts } from './relay-prompts-api'

vi.mock('./relay-prompts-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./relay-prompts-api')>()), fetchRelayPrompts: vi.fn(),
}))

const H = 'h1'
const A = '192.0.2.1'
const B = '192.0.2.2'
const PART = { head: '[head] ', tail: '' }
const PROMPTS: RelayPrompts = {
  write: 'default write', fix: 'default fix', seed: 'default seed',
  defaults: { write: 'default write', fix: 'default fix', seed: 'default seed' },
  fixed: { write: PART, fix: PART, seed: PART },
  variables: ['path'],
}
const SET = { auto: true, threshold: 70, idle: true }

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

/** B holds other revisions than A, all of them valid for a PUT to B. */
function configOf(ip: string) {
  const revision = ip === A ? 3 : 40
  const row = (items: unknown) => ({ items, revision })
  const icon = { kind: 'phosphor', value: 'Terminal' }
  return {
    projects: row([{ id: 'p1', name: 'One', slug: 'one', path: '/1' }, { id: 'p2', name: 'Two', slug: 'two', path: '/2' }]),
    commands: row([{ id: 'p1', name: 'One', command: 'one', icon }, { id: 'p2', name: 'Two', command: 'two', icon }]),
    quickReplies: row([{ id: 'p1', title: 'One', content: 'one' }, { id: 'p2', title: 'Two', content: 'two' }]),
    resumeTemplates: row({}),
    relay: row({}),
    compaction: row({ solo: SET, team: SET }),
  }
}

/** The PUTs each daemon got, and the answers A still owes. */
let puts: Array<{ ip: string; url: string }>
let owed: Array<() => void>
let stopLoader: () => void
/** What A answers a PUT with. */
let lateStatus: number

const putsTo = (ip: string) => puts.filter((p) => p.ip === ip)
const setHost = (ip: string) => useHostStore.setState({
  hosts: { [H]: { id: H, name: 'mlab', ip, port: 7860, order: 0 } },
  hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' } },
})
const projectsRevision = () => useHostConfigStore.getState().byHost[H]?.revisions.projects

beforeEach(async () => {
  puts = []
  owed = []
  lateStatus = 200
  vi.mocked(fetchRelayPrompts).mockReset().mockResolvedValue(PROMPTS)
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { hostname, pathname } = new URL(input)
    if (init?.method !== 'PUT') return json(configOf(hostname))
    puts.push({ ip: hostname, url: pathname })
    const { items, baseRevision } = JSON.parse(String(init.body)) as { items: unknown; baseRevision: number }
    if (hostname === A) await new Promise<void>((resolve) => { owed.push(resolve) })
    if (hostname === A && lateStatus !== 200) return new Response('boom', { status: lateStatus })
    return json({ items, revision: baseRevision + 1 })
  }))
  useHostConfigStore.setState({ byHost: {} })
  setHost(A)
  stopLoader = startHostConfigLoader()
  await waitFor(() => expect(projectsRevision()).toBe(3))
})

afterEach(() => {
  stopLoader()
  useHostConfigStore.getState().forget(H)
  vi.unstubAllGlobals()
})

/** With one PUT to A in flight and one save queued: move the host to B, let B load, then let A answer. */
async function moveToBThenAnswerA() {
  await waitFor(() => expect(putsTo(A)).toHaveLength(1))
  await act(async () => { setHost(B) })
  await waitFor(() => expect(projectsRevision()).toBe(40))
  expect(putsTo(B)).toEqual([])
  await act(async () => { owed.shift()?.() })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

describe('a save queued for one daemon never reaches the one the host moved to', () => {
  it('relay prompts', async () => {
    render(<RelaySection hostId={H} />)
    await screen.findByTestId('relay-prompt-fix')
    for (const kind of ['fix', 'seed']) {
      fireEvent.change(screen.getByTestId(`relay-prompt-${kind}-box`), { target: { value: `my ${kind}` } })
      fireEvent.click(screen.getByTestId(`relay-prompt-${kind}-save`))
    }
    await moveToBThenAnswerA()
    expect(puts).toEqual([{ ip: A, url: '/api/hostconfig/relay' }])
  })

  it('compaction, and says the save failed', async () => {
    render(<CompactionSection hostId={H} />)
    fireEvent.click(screen.getByTestId('compaction-solo-idle'))
    fireEvent.click(screen.getByTestId('compaction-team-idle'))
    await moveToBThenAnswerA()
    expect(puts).toEqual([{ ip: A, url: '/api/hostconfig/compaction' }])
    expect(screen.getByTestId('compaction-save-error').textContent).toContain(H)
  })

  it('resume templates, says the save failed and keeps the text', async () => {
    render(<ResumeTemplateSettings hostId={H} />)
    for (const agent of ['cc', 'codex']) {
      const el = screen.getByTestId(`resume-template-input-${agent}-exact`)
      fireEvent.change(el, { target: { value: `my ${agent} {id}` } })
      fireEvent.blur(el)
    }
    await moveToBThenAnswerA()
    expect(puts).toEqual([{ ip: A, url: '/api/hostconfig/resume-templates' }])
    expect(screen.getByTestId('resume-template-save-error').textContent).toContain(H)
    expect((screen.getByTestId('resume-template-input-codex-exact') as HTMLInputElement).value).toBe('my codex {id}')
  })

  it.each<CollectionKind>(['projects', 'commands', 'quick-replies'])('%s, says the save failed and is no longer pending', async (kind) => {
    const { result } = renderHook(() => useHostConfigCollection(H, kind))
    let second!: Promise<boolean>
    act(() => {
      void result.current.move('p1', 1)
      second = result.current.remove('p2')
    })
    await moveToBThenAnswerA()
    expect(puts).toEqual([{ ip: A, url: `/api/hostconfig/${kind}` }])
    await expect(second).resolves.toBe(false)
    expect(result.current.saveError?.text).toContain(H)
    expect(result.current.pending).toBe(false)
  })
})

describe('a daemon that never answers does not hold the one the host moved to (#4336)', () => {
  it('a save made after the move reaches the new daemon and is done, while the old PUT is still in the air', async () => {
    const { result } = renderHook(() => useHostConfigCollection(H, 'projects'))
    act(() => { void result.current.move('p1', 1) })
    await waitFor(() => expect(putsTo(A)).toHaveLength(1))
    expect(result.current.pending).toBe(true)
    await act(async () => { setHost(B) })
    await waitFor(() => expect(projectsRevision()).toBe(40))
    expect(result.current.pending).toBe(false)

    act(() => { void result.current.remove('p2') })
    await waitFor(() => expect(putsTo(B)).toHaveLength(1))
    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(projectsRevision()).toBe(41)
    expect(result.current.items.map((i) => i.id)).toEqual(['p1'])

    // The old daemon's late answer changes nothing.
    await act(async () => { owed.shift()?.() })
    expect(projectsRevision()).toBe(41)
    expect(result.current.pending).toBe(false)
    expect(result.current.saveError).toBeNull()
  })

  it.each([['takes', 200], ['refuses', 500]])('a dialog save the old daemon %s late leaves the dialog opened since alone', async (_name, status) => {
    const { result } = renderHook(() => useHostConfigCollection<HostProject>(H, 'projects'))
    const [p1, p2] = result.current.items
    act(() => { result.current.openEditor(p1) })
    act(() => { result.current.submit({ ...p1, name: 'Edited' }) })
    await waitFor(() => expect(putsTo(A)).toHaveLength(1))
    await act(async () => { setHost(B) })
    await waitFor(() => expect(projectsRevision()).toBe(40))
    act(() => { result.current.closeEditor() })
    act(() => { result.current.openEditor(p2) })

    lateStatus = status
    await act(async () => { owed.shift()?.() })
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(result.current.editing).toEqual(p2)
    // A failure is still said, but not inside a dialog that did not make that save.
    expect(result.current.saveError?.target).toBe(status === 200 ? undefined : 'list')
  })

  it('a dialog closed while its save was out and opened again on the same row stays open', async () => {
    const { result } = renderHook(() => useHostConfigCollection<HostProject>(H, 'projects'))
    const [p1] = result.current.items
    act(() => { result.current.openEditor(p1) })
    act(() => { result.current.submit({ ...p1, name: 'Edited' }) })
    await waitFor(() => expect(putsTo(A)).toHaveLength(1))
    act(() => { result.current.closeEditor() })
    act(() => { result.current.openEditor(p1) })
    await act(async () => { owed.shift()?.() })
    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(result.current.editing).toEqual(p1)
  })

  it('two saves for one daemon still go one at a time', async () => {
    const { result } = renderHook(() => useHostConfigCollection(H, 'projects'))
    act(() => {
      void result.current.move('p1', 1)
      void result.current.remove('p2')
    })
    await waitFor(() => expect(putsTo(A)).toHaveLength(1))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(putsTo(A)).toHaveLength(1)
    await act(async () => { owed.shift()?.() })
    await waitFor(() => expect(putsTo(A)).toHaveLength(2))
    expect(result.current.pending).toBe(true)
    await act(async () => { owed.shift()?.() })
    await waitFor(() => expect(result.current.pending).toBe(false))
  })
})
