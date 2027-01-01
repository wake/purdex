// hooks/ask-retry.test.ts — the card lives as long as the native dialog (#4634; lead-team spec §6.6 step 2).
// `clock.sleep` is FAKE here: each sleep is recorded and released at once, or held until the test or the mod's abort signal ends it.
// A test whose scenario never happens answers the native dialog after FALLBACK_MS, so a red is an assertion, not a timeout.
import { test, expect } from 'claude-code/testing'

const Q = [{ question: '紅還是藍？', header: '顏色', options: [{ label: '紅', description: 'r' }, { label: '藍', description: 'b' }], multiSelect: false }]
const NATIVE_RED = { ref: 1, result: { questions: Q, answers: { '紅還是藍？': '紅' }, annotations: {} }, text: 'Your questions have been answered', isReadOnly: true }
const BLUE = { questions: Q, answers: { '紅還是藍？': '藍' } }
const FALLBACK_MS = 1500
const SETTLE_MS = 3000

const ok = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
const row = (id: string) => ok(JSON.stringify({ id }))
const answered = (answer = '藍') => ok(JSON.stringify({ state: 'answered_remote', hook: { answers: { '紅還是藍？': answer } } }))
const closed = (reason: string) => ok(JSON.stringify({ state: 'closed', reason }))
const STILL = ok('{"state":"still_open"}')
const DOWN = ok('', 20, 'pdx ask: daemon 沒有回應 daemon_unavailable\n')
const never = () => new Promise<never>(() => {})
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean) { for (let i = 0; i < 200 && !cond(); i++) await tick() }

type Sleep = { ms: number; aborted: boolean }
// rig: `script(sub, n, argv)` is the daemon: the answer to the n-th call (1-based) of that subcommand.
function rig(on: any, script: (sub: string, n: number, argv: string[]) => unknown, holdSleeps = false) {
  const calls: string[][] = []
  const sleeps: Sleep[] = []
  const logs: string[] = []
  const count: Record<string, number> = {}
  let answerNative: (v: unknown) => void = () => {}
  on('session.id', () => ({ value: 'sess-test' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('fs.read', () => ({ deny: 'ENOENT' }))
  on('ui.log', (_$: any, e: any) => { logs.push(e.text); return { value: undefined } })
  on('clock.sleep', (_$: any, e: any, next: any) => {
    const s = { ms: e.ms, aborted: false }
    sleeps.push(s)
    // the settle cap is not a backoff: it is released shortly, long after a healthy daemon has answered
    if (e.ms === SETTLE_MS) return tick(50).then(() => ({ value: undefined }))
    if (!holdSleeps) return Promise.resolve({ value: undefined })
    return new Promise((res) => next.signal.addEventListener('abort', () => { s.aborted = true; res({ value: undefined }) }))
  })
  on('process.run', (_$: any, e: any) => {
    const argv = [...e.argv]
    calls.push(argv)
    const sub = argv[2]
    count[sub] = (count[sub] ?? 0) + 1
    return script(sub, count[sub], argv)
  })
  on('tool.call', { tool: 'AskUserQuestion' }, () => new Promise((res) => {
    answerNative = res
    setTimeout(() => res(NATIVE_RED), FALLBACK_MS)
  }))
  return {
    calls, sleeps, logs,
    subs: () => calls.map((a) => a[2]),
    ms: () => sleeps.map((s) => s.ms),
    waitedOn: () => calls.filter((a) => a[2] === 'wait').map((a) => a[3]),
    reports: () => calls.filter((a) => a[2] === 'report').map((a) => a.slice(2, 5)),
    answer: () => answerNative(NATIVE_RED),
  }
}
const ask = ($: any) => $.tool.call({ tool: 'AskUserQuestion', questions: Q })

test('a lapsed lease closed the row as abandoned ⇒ a card is open again, and the remote answer to it counts', async ($, on) => {
  const r0 = rig(on, (sub, n) => (sub === 'begin' ? row('a' + n) : n === 1 ? closed('abandoned') : answered()))
  expect((await ask($)).result).toEqual(BLUE)
  expect(r0.subs()).toEqual(['begin', 'wait', 'begin', 'wait'])
  expect(r0.waitedOn()).toEqual(['a1', 'a2'])
  const toolUse = (a: string[]) => a[a.indexOf('--tool-use') + 1]
  expect(toolUse(r0.calls[2])).toBe(toolUse(r0.calls[0]))
  expect(r0.ms()).toEqual([5000])
})

test('closed not_found ⇒ the row is opened again', async ($, on) => {
  const r0 = rig(on, (sub, n) => (sub === 'begin' ? row('a' + n) : n === 1 ? closed('not_found') : answered()))
  expect((await ask($)).result).toEqual(BLUE)
  expect(r0.waitedOn()).toEqual(['a1', 'a2'])
})

for (const [name, failure] of [
  ['exits non-zero', DOWN],
  ['is refused by the host', 'reject'],
  ['answers a body the mod cannot read', ok('not json')],
] as const) {
  test(`a wait that ${name} ⇒ the same id is waited on again and gets the answer already given`, async ($, on) => {
    const r0 = rig(on, (sub, n) => {
      if (sub === 'begin') return row('b1')
      if (n > 1) return answered()
      if (failure === 'reject') throw new Error('the child was killed')
      return failure
    })
    expect((await ask($)).result).toEqual(BLUE)
    expect(r0.subs()).toEqual(['begin', 'wait', 'wait'])
    expect(r0.waitedOn()).toEqual(['b1', 'b1'])
    expect(r0.ms()).toEqual([5000])
  })
}

test('the daemon unreachable for a while ⇒ begin is retried with backoff until it is back', async ($, on) => {
  const r0 = rig(on, (sub, n) => (sub === 'begin' ? (n <= 3 ? DOWN : row('c1')) : answered()))
  expect((await ask($)).result).toEqual(BLUE)
  expect(r0.subs()).toEqual(['begin', 'begin', 'begin', 'begin', 'wait'])
  expect(r0.ms()).toEqual([5000, 30000, 60000])
})

test('no_responders when the question is asked ⇒ a later begin opens the card', async ($, on) => {
  const r0 = rig(on, (sub, n) => (sub === 'begin' ? (n === 1 ? ok('', 13, 'pdx ask: x no_responders\n') : row('d1')) : answered()))
  expect((await ask($)).result).toEqual(BLUE)
  expect(r0.subs()).toEqual(['begin', 'begin', 'wait'])
})

test('backoff: 5 s, 30 s, then 60 s each time; a still_open round starts it over', async ($, on) => {
  const r0 = rig(on, (sub, n) => {
    if (sub === 'begin') return row('e1')
    if (n <= 4 || n === 6) return DOWN
    return n === 5 ? STILL : answered()
  })
  expect((await ask($)).result).toEqual(BLUE)
  expect(r0.ms()).toEqual([5000, 30000, 60000, 60000, 5000])
})

test('the dialog ends during a backoff after a failed begin ⇒ back at once, the sleep aborted, no further call', async ($, on) => {
  const r0 = rig(on, () => DOWN, true)
  const p = ask($)
  await until(() => r0.sleeps.length === 1)
  r0.answer()
  expect((await p).result).toEqual(NATIVE_RED.result)
  await tick(30)
  expect(r0.sleeps).toEqual([{ ms: 5000, aborted: true }])
  expect(r0.subs()).toEqual(['begin'])
})

test('the dialog ends during a backoff after a failed wait ⇒ the row is reported by its id, nothing else is called', async ($, on) => {
  const r0 = rig(on, (sub) => (sub === 'begin' ? row('f1') : sub === 'wait' ? DOWN : ok('{}')), true)
  const p = ask($)
  await until(() => r0.sleeps.length === 1)
  r0.answer()
  expect((await p).result).toEqual(NATIVE_RED.result)
  await tick(30)
  expect(r0.sleeps[0]).toEqual({ ms: 5000, aborted: true })
  expect(r0.subs()).toEqual(['begin', 'wait', 'report'])
  expect(r0.reports()).toEqual([['report', 'f1', 'answered_local']])
})

test('answered in the terminal after a re-open ⇒ the report goes by the new id', async ($, on) => {
  const r0 = rig(on, (sub, n) => {
    if (sub === 'begin') return row('g' + n)
    if (sub === 'wait') return n === 1 ? closed('abandoned') : never()
    return ok('{}')
  })
  const p = ask($)
  await until(() => r0.waitedOn().length === 2)
  r0.answer()
  await p
  expect(r0.reports()).toEqual([['report', 'g2', 'answered_local']])
})

test('answered in the terminal while the re-open begin is in flight ⇒ reported by the tool use, since that begin', async ($, on) => {
  let since2 = 0
  const r0 = rig(on, (sub, n) => {
    if (sub === 'begin') {
      if (n === 1) return row('h1')
      since2 = Date.now()
      return never()
    }
    if (sub === 'wait') return tick(20).then(() => closed('abandoned'))
    return ok('{}')
  })
  const p = ask($)
  await until(() => since2 > 0)
  const t0 = since2
  r0.answer()
  await p
  const reports = r0.calls.filter((a) => a[2] === 'report')
  expect(reports.length).toBe(1)
  expect(reports[0]).toContain('--detach')
  const since = Number(reports[0][reports[0].indexOf('--since') + 1])
  expect(since).toBeLessThanOrEqual(t0)
  expect(since).toBeGreaterThanOrEqual(t0 - 15) // not the first begin's, taken 20 ms earlier
})

// The daemon would hand the same answered row back to another begin, so the remote side ends there.
test('a remote answer that does not fit the questions ⇒ never opened again; the terminal answer is reported to that row', async ($, on) => {
  const r0 = rig(on, (sub, n) => {
    // a second begin never answers, so a mod that did re-open stops here instead of spinning on the fake sleeps
    if (sub === 'begin') return n === 1 ? row('i1') : never()
    return sub === 'wait' ? ok('{"state":"answered_remote","hook":{"answers":{"別的題目？":"x"}}}') : ok('{}')
  })
  const p = ask($)
  await until(() => r0.calls.length === 2)
  await tick(30)
  r0.answer()
  expect((await p).result).toEqual(NATIVE_RED.result)
  expect(r0.ms()).not.toContain(5000) // no backoff: the remote side ended
  expect(r0.subs()).toEqual(['begin', 'wait', 'report'])
  expect(r0.reports()).toEqual([['report', 'i1', 'answered_local']])
})

// A begin whose reply was lost may have opened the row: the report by tool use must reach back to before it.
test('answered while a second begin is in flight, the first having failed ⇒ since is from before the first', async ($, on) => {
  let t1 = 0
  let inFlight = false
  const r0 = rig(on, (sub, n) => {
    if (sub !== 'begin') return ok('{}')
    if (n === 1) { t1 = Date.now(); return tick(30).then(() => DOWN) }
    inFlight = true
    return never()
  })
  const p = ask($)
  await until(() => inFlight)
  r0.answer()
  await p
  const report = r0.calls.find((a) => a[2] === 'report')!
  expect(Number(report[report.indexOf('--since') + 1])).toBeLessThanOrEqual(t1)
})

// The same when that second begin does come back within the settle cap, but without an id: the row the first one may have
// opened is still there.
test('answered while a second begin is in flight that then fails, the first having failed ⇒ reported by the tool use', async ($, on) => {
  let t1 = 0
  let inFlight = false
  const r0 = rig(on, (sub, n) => {
    if (sub !== 'begin') return ok('{}')
    if (n === 1) { t1 = Date.now(); return tick(30).then(() => DOWN) }
    inFlight = true
    return tick(20).then(() => DOWN)
  })
  const p = ask($)
  await until(() => inFlight)
  r0.answer()
  await p
  const reports = r0.calls.filter((a) => a[2] === 'report')
  expect(reports.length).toBe(1)
  expect(reports[0]).toContain('--detach')
  expect(Number(reports[0][reports[0].indexOf('--since') + 1])).toBeLessThanOrEqual(t1)
})

for (const [name, script] of [
  ['closed dismissed', (sub: string) => (sub === 'begin' ? row('j1') : closed('dismissed'))],
  ['begin exit 21', () => ok('', 21, 'pdx ask: x unsupported\n')],
  ['begin exit 2', () => ok('', 2, 'pdx ask: unknown flag\n')],
] as const) {
  test(`${name} ⇒ never opened again`, async ($, on) => {
    const r0 = rig(on, script)
    const p = ask($)
    await until(() => r0.calls.length === (name === 'closed dismissed' ? 2 : 1))
    await tick(30)
    r0.answer()
    expect((await p).result).toEqual(NATIVE_RED.result)
    expect(r0.sleeps).toEqual([])
    expect(r0.subs()).toEqual(name === 'closed dismissed' ? ['begin', 'wait'] : ['begin'])
  })
}

test('the log carries codes only: never what pdx printed', async ($, on) => {
  const r0 = rig(on, (sub, n) => (sub === 'begin' ? row('k1') : n === 1 ? ok('{"state":"weird","secret":"ANSWER-TEXT"}') : answered()))
  await ask($)
  expect(r0.logs.join('\n')).not.toContain('ANSWER-TEXT')
  expect(r0.logs.length).toBe(1)
})
