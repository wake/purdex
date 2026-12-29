// hooks/turn-refusal.test.ts — the "stopped while asked" verdict (turn-refusal.js) through the whole mod, run by
// `claude plugin test cmd/pdx/plugin/purdex`. A trimmed copy of events.test.ts's world: the daemon acks every batch, and
// the `on` hooks stand beneath the mod as the engine.
import { test, expect, mock } from 'claude-code/testing'
import { REFUSED } from './turn-refusal.js'

const SID1 = 'aaaaaaaa-1111-4111-8111-111111111111'
const SID2 = 'bbbbbbbb-2222-4222-8222-222222222222'
const PDX_JSON = JSON.stringify({ pdx: '/opt/pdx/bin/pdx', data_dir: '/tmp/pdx', config: '/tmp/pdx/config.toml', mod_socket: '/tmp/pdxm-test/mod.sock' })
const HELLO = JSON.stringify({ ok: true, role: 'none', self_relay: 'on', threshold: 70, min_growth: 20000 })
const REFUSAL = { ref: 1, result: REFUSED + '. The tool use was rejected' }

type Answer = { status: number; text?: string }
const never = () => new Promise<never>(() => {})

function world(on: any, opts: { bash?: any; stop?: Promise<void>; promptNext?: (n: number) => Answer | Promise<Answer> } = {}) {
  const w = { posts: [] as any[], sid: SID1, bash: opts.bash ?? REFUSAL, clock: mock.clock(on) }
  let nexts = 0
  const value = (a: Answer) => ({ value: { status: a.status, ok: a.status < 300, headers: { 'content-type': 'application/json' }, text: a.text ?? '' } })
  on('http.fetch', async (_$: any, e: any) => {
    const url = String(e.url)
    if (e.init?.method === 'GET') return value({ status: 200, text: JSON.stringify({ role: 'none', members: 0, team_label: '' }) })
    if (url.endsWith('/prompt/next')) return value(await (opts.promptNext ? opts.promptNext(++nexts) : never()))
    if (!url.endsWith('/events')) return value({ status: url.endsWith('/result') ? 200 : 204 })
    const body = JSON.parse(e.init.body)
    w.posts.push(body)
    return value({ status: 200, text: JSON.stringify({ ack: body.events[body.events.length - 1].seq }) })
  })
  on('session.id', async () => ({ value: w.sid }))
  on('session.version', async () => ({ value: { version: '2.1.293', base: '2.1.293' } }))
  on('session.surfaces', async () => ({ value: ['terminal'] }))
  on('session.usage', async () => ({ value: { startedAt: 0, context: { tokens: 1000, window: 200000, percent: 1 }, rateLimits: [] } }))
  on('agent.list', async () => ({ value: [] }))
  on('fs.read', async (_$: any, e: any) => (e.path.endsWith('/pdx.json') ? { value: PDX_JSON } : { deny: 'ENOENT' }))
  on('process.run', async (_$: any, e: any) => ({ value: { exitCode: 0, stdout: e.argv[2] === 'hello' ? HELLO : '{}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('command.register', async (_$: any, e: any) => ({ value: { command: e.name } }))
  on('ui.log', async () => ({ value: undefined }))
  on('ui.invalidate', async () => ({ value: undefined }))
  on('turn.abort', async () => ({ value: undefined }))
  on('session.start', async (_$: any, e: any) => ({ cwd: e.cwd }))
  on('turn.start', async (_$: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', async (_$: any, e: any) => ({ text: e.answer }))
  on('classic.SessionStart', async () => ({}))
  on('classic.Stop', async () => { await opts.stop; return {} })
  on('tool.call', { tool: 'Bash' }, async () => w.bash)
  return w
}

type W = ReturnType<typeof world>

const start = async ($: any, w: W) => {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await w.clock.settle()
}
const turnStart = ($: any, id: string) => $.turn.start({ text: 'hi', turnId: id })
const turnDone = ($: any, id: string, more: any = {}) => $.turn.complete({ answer: 'ok', reason: 'answer', durationMs: 12, isAborted: false, turnId: id, ...more })
const bash = ($: any, more: any = {}) => $.tool.call({ tool: 'Bash', command: 'ls', ...more } as any)
const stop = ($: any) => $.classic.Stop({ stop_hook_active: false } as any)

// The data of every turn.complete the daemon got, once per seq.
async function completes(w: W) {
  await w.clock.advance(1000)
  const seen = new Map<number, any>()
  for (const p of w.posts) for (const e of p.events) seen.set(e.seq, e)
  return [...seen.values()].sort((a, b) => a.seq - b.seq).filter((e) => e.type === 'turn.complete').map((e) => e.data)
}

const refusedTurn = async ($: any, w: W) => {
  await start($, w)
  await turnStart($, 't1')
  await bash($)
  await turnDone($, 't1')
}
const RETRACTION = { turn_id: 't1', reason: 'answer', duration_ms: 0, aborted: false, retracted: true }

test('a refused tool with no Stop is an interrupted turn', async ($, on) => {
  const w = world(on)
  await refusedTurn($, w)
  expect(await completes(w)).toEqual([{ turn_id: 't1', reason: 'answer', duration_ms: 12, aborted: true, inferred: true }])
})

test('a refusal the turn went on from is not', async ($, on) => {
  const w = world(on)
  await start($, w)
  await turnStart($, 't1')
  await bash($)
  await stop($)
  await turnDone($, 't1')
  const done = await completes(w)
  expect(done).toHaveLength(1)
  expect(done[0].aborted).toBe(false)
})

test('a Stop that lands after takes it back', async ($, on) => {
  const w = world(on)
  await refusedTurn($, w)
  await stop($)
  const done = await completes(w)
  expect(done).toHaveLength(2)
  expect(done[1]).toEqual(RETRACTION)
})

test('a second late Stop sends nothing', async ($, on) => {
  const w = world(on)
  await refusedTurn($, w)
  await stop($)
  await stop($)
  expect(await completes(w)).toHaveLength(2)
})

test('a Stop after the next turn began takes nothing back', async ($, on) => {
  const w = world(on)
  await refusedTurn($, w)
  await turnStart($, 't2')
  await stop($)
  const done = await completes(w)
  expect(done).toHaveLength(1)
  expect(done[0].retracted).toBeUndefined()
})

test('an engine abort is never taken back', async ($, on) => {
  const w = world(on)
  await start($, w)
  await turnStart($, 't1')
  await bash($)
  await turnDone($, 't1', { isAborted: true })
  await stop($)
  const done = await completes(w)
  expect(done).toHaveLength(1)
  expect(done[0]).toEqual({ turn_id: 't1', reason: 'answer', duration_ms: 12, aborted: true })
})

test('Purdex\'s own interrupt is never taken back', async ($, on) => {
  let open: () => void = () => {}
  const door = new Promise<void>((r) => { open = r })
  const job = { id: 'pj-' + '0'.repeat(32), kind: 'interrupt', session_id: SID1 }
  const w = world(on, { promptNext: (n) => (n === 1 ? door.then(() => ({ status: 200, text: JSON.stringify({ job }) })) : never()) })
  await start($, w)
  await turnStart($, 't1')
  await bash($)
  open()
  await w.clock.settle()
  await turnDone($, 't1') // the engine's own completion of the turn the mod already closed
  await stop($)
  const done = await completes(w)
  expect(done[0]).toEqual({ turn_id: 't1', reason: 'aborted', duration_ms: 0, aborted: true })
  expect(done.filter((d) => d.retracted)).toEqual([])
  expect(done.filter((d) => d.aborted)).toHaveLength(1)
})

test('a late completion of an earlier turn does not use up the refusal', async ($, on) => {
  const w = world(on)
  await start($, w)
  await turnStart($, 't1')
  await turnDone($, 't1')
  await turnStart($, 't2')
  await bash($)
  await turnDone($, 't1') // the engine reports t1 once more
  await turnDone($, 't2')
  expect((await completes(w)).map((d) => [d.turn_id, d.aborted])).toEqual([['t1', false], ['t1', false], ['t2', true]])
})

test('a refusal that comes back in the next turn is not that turn\'s', async ($, on) => {
  let open: (r: any) => void = () => {}
  const w = world(on, { bash: new Promise((r) => { open = r }) })
  await start($, w)
  await turnStart($, 't1')
  const slow = bash($)
  await turnDone($, 't1')
  await turnStart($, 't2')
  open(REFUSAL)
  await slow
  await turnDone($, 't2')
  expect((await completes(w)).map((d) => [d.turn_id, d.aborted])).toEqual([['t1', false], ['t2', false]])
})

test('a Stop still running when the next turn begins does not touch that turn', async ($, on) => {
  let open: () => void = () => {}
  const w = world(on, { stop: new Promise<void>((r) => { open = r }) })
  await start($, w)
  await turnStart($, 't1')
  const slow = stop($)
  await turnDone($, 't1')
  await turnStart($, 't2')
  await bash($)
  await turnDone($, 't2')
  open()
  await slow
  expect((await completes(w)).map((d) => [d.turn_id, d.aborted])).toEqual([['t1', false], ['t2', true]])
})

test('a completion too old to be remembered does not use up the refusal', async ($, on) => {
  const w = world(on)
  await start($, w)
  for (let i = 1; i <= 9; i++) {
    await turnStart($, 't' + i)
    await turnDone($, 't' + i)
  }
  await turnStart($, 't10')
  await bash($)
  await turnDone($, 't1')
  await turnDone($, 't10')
  expect((await completes(w)).slice(-2).map((d) => [d.turn_id, d.aborted])).toEqual([['t1', false], ['t10', true]])
})

test('a session switch forgets the refusal', async ($, on) => {
  const w = world(on)
  await start($, w)
  await turnStart($, 't1')
  await bash($)
  w.sid = SID2
  await $.classic.SessionStart({ source: 'clear' })
  await turnDone($, 't2') // the new conversation's, its turn.start missed
  const done = await completes(w)
  expect(done).toHaveLength(1)
  expect(done[0].aborted).toBe(false)
})

for (const [name, result, call] of [
  ['a subagent\'s refusal does not count', REFUSAL, { agentId: 'ag-1' }],
  ['output that prints the sentence does not count', { ref: 1, result: { stdout: REFUSED, stderr: '', interrupted: false }, text: REFUSED }, {}],
  ['an unknown wording is left unknown', { ref: 1, result: 'Error: something else' }, {}],
] as const) {
  test(name, async ($, on) => {
    const w = world(on, { bash: result })
    await start($, w)
    await turnStart($, 't1')
    await bash($, call)
    await turnDone($, 't1')
    const done = await completes(w)
    expect(done).toHaveLength(1)
    expect(done[0].aborted).toBe(false)
  })
}
