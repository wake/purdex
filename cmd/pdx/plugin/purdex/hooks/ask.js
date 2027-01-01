// Purdex mod — 分流 for AskUserQuestion (lead-team spec §6.6 steps 1–7, U19; facts M24).
//
// The engine's own dialog is drawn untouched (`next(e)` issued, not awaited) and raced
// against the daemon: `pdx ask begin` opens a hook_ask row for the connected clients,
// `pdx ask wait` long-polls it in bounded rounds (each ≤ 9 min, inside $.process.run's
// ten-minute cap), and whichever answers first wins. Terminal first ⇒ the native result
// is returned unchanged and reported as answered_local; remote first ⇒ `{ result }` is
// returned, which closes the native dialog at once (a reply in words instead of answers
// returns `{ deny }` the same way); Esc ⇒ dismissed.
//
// The card lives as long as the dialog (#4634, remoteSide): no responder, a daemon that is
// down, a failed wait or a lapsed row are retried with a backoff (RETRY_MS) until the
// dialog ends; meanwhile the native dialog runs alone.
//
// This module runs in every interactive Claude Code session on the host, so it fails
// open everywhere: nothing of ours ever holds the dialog (`next(e)` goes out before the
// first daemon call), and nothing of ours holds the person's answer for long once they
// gave it in the terminal (SETTLE_MS below). The hook keeps a call of its own in flight
// the whole time it waits — the native `next(e)`, a `pdx ask` child or a backoff sleep — so its
// 10 s budget (HookBudget) stands still however long the dialog stays up.

const WAIT_TIMEOUT_MS = 590_000 // $.process.run is capped at 600 000; `pdx ask wait` returns after ≤ 9 min
const CALL_TIMEOUT_MS = 40_000 // begin / report: the daemon client's 30 s restart grace plus room

// SETTLE_MS bounds how long the person's terminal answer waits on us. Once the native
// dialog has settled, the mod still owes the daemon its report (and, when the person
// answered before `pdx ask begin` replied, begin's answer first). It waits for those at
// most this long, then returns the native result regardless; whatever is still out goes
// on by itself and is not awaited. The trade-off: a healthy daemon answers in tens of
// milliseconds, so the report lands while the dispatch is alive and the answer is delayed
// by that much only; a daemon that is down or restarting (its client waits 30 s) costs
// the person SETTLE_MS at most (plus the few milliseconds of `report --detach`), and the
// report is then handed to a process of its own that lands it after the hook returned
// (detachReport below) — the engine may end a hook's children once it returns.
const SETTLE_MS = 3_000

// RETRY_MS: the pauses between tries of the remote side while the dialog is up; the last one repeats.
const RETRY_MS = [5_000, 30_000, 60_000]

// CHAT_PREFIX heads the person's reply when they answered in words instead of picking
// (the phone's "chat about this"). The model reads `prefix + blank line + reply` as the
// tool's error result — the channel the native "Chat about this" ends in.
const CHAT_PREFIX = 'The user did not pick an answer and replied instead:'

const parse = (s) => { try { return JSON.parse(s) } catch { return null } }
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

// log writes to the debug log only: a session asked a question with no App connected
// gets no line in its transcript.
function log($, text) {
  try {
    const p = $.ui.log('pdx-ask: ' + text, { to: 'debug' })
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch {}
}

// pdxConfig reads pdx.json beside VERSION (P5b-1's extractor writes it; the install flow
// does not put pdx on PATH): the binary to run and the installing daemon's config, which
// every call carries as `--config` so a second daemon on this machine is never the one
// asked (as register.js). Absent — as under `claude plugin test` — it is `pdx` from PATH
// and pdx's own default config. Read once per tool.call: the binary can move between sessions.
async function pdxConfig($) {
  let cfg = null
  try { cfg = parse(await $.fs.read($.plugin.root + '/pdx.json')) } catch {}
  return {
    bin: isObject(cfg) && typeof cfg.pdx === 'string' && cfg.pdx ? cfg.pdx : 'pdx',
    config: isObject(cfg) && typeof cfg.config === 'string' ? cfg.config : '',
  }
}

// ask runs `<pdx> ask <args> [--config <path>]`. The child is started at once (the call
// is out before this returns), whoever awaits it.
function ask($, cfg, args, timeoutMs) {
  return $.process.run([cfg.bin, 'ask', ...args, ...(cfg.config ? ['--config', cfg.config] : [])], { timeoutMs })
}

// stderrCode reads the API code `pdx ask` prints as the LAST whitespace-separated stderr
// token (`pdx ask: <detail> <code>`, the same shape as `pdx relay`); for the log line
// only.
function stderrCode(r) {
  return ((r && r.stderr) || '').trim().split(/\s+/).pop() || ''
}

// openedId is the row id a begin answered with: exit 0 and `{"id":…}` (a 409 ask_open is
// adopted by the CLI and reads the same), else '' — no_responders (13), daemon down (20),
// unsupported (21), usage (2), invalid_response (1), a body without an id, a rejected call.
function openedId(b) {
  if (b.who !== 'begin' || b.r.exitCode !== 0) return ''
  const o = parse(b.r.stdout)
  return isObject(o) && typeof o.id === 'string' ? o.id : ''
}

// beginFailure is what the log says of a begin that opened no row.
function beginFailure(b) {
  return b.who === 'begin' ? 'begin exit ' + b.r.exitCode + ' ' + stderrCode(b.r) : 'begin failed'
}

// What the native dialog settled to, read for the report: the answers when the person
// answered, else a dismissal (Esc, an interrupted turn, an error, a rejected next).
function nativeOutcome(n) {
  const r = n.who === 'native' ? n.r : null
  const answers = r && r.deny === undefined && r.isError !== true && r.result && r.result.answers
  return isObject(answers) && Object.keys(answers).length > 0
    ? { state: 'answered_local', hook: { answers } }
    : { state: 'dismissed' }
}

// answersFit reports whether a remote answer answers exactly the questions asked: one
// non-empty string per question text and no other key. A multi-select is the comma-joined
// labels and free text is any string (M24 P-A: both pass the output schema), so the value
// is not checked against the options. A remote answer that does not fit must not close the
// dialog: the person would lose it for an incomplete or wrong answer.
function answersFit(questions, answers) {
  if (!Array.isArray(questions) || questions.length === 0 || !isObject(answers)) return false
  const asked = new Set()
  for (const q of questions) {
    if (!isObject(q) || typeof q.question !== 'string' || q.question === '') return false
    asked.add(q.question)
  }
  const keys = Object.keys(answers)
  if (keys.length !== asked.size) return false
  return keys.every((k) => asked.has(k) && typeof answers[k] === 'string' && answers[k].trim() !== '')
}

// report tells the daemon how the terminal settled the row. Never rejects.
function report($, cfg, id, outcome) {
  const args = ['report', id, outcome.state]
  if (outcome.hook) args.push('--hook', JSON.stringify(outcome.hook))
  return ask($, cfg, args, CALL_TIMEOUT_MS).then((r) => {
    if (r.exitCode !== 0) log($, 'report ' + outcome.state + ' exit ' + r.exitCode + ' ' + stderrCode(r))
  }, () => log($, 'report ' + outcome.state + ' failed'))
}

// DETACH_TIMEOUT_MS bounds the `report --detach` call: it only starts the detached
// report and exits (milliseconds), so this is a guard, not a wait.
const DETACH_TIMEOUT_MS = 2_000

// detachReport hands the report to a process of its own (`pdx ask report --detach`,
// setsid): it lands after this hook has returned, whatever the engine then does with the
// hook's children. Used when the in-dispatch report has not landed within SETTLE_MS — a
// report lost after a remote CAS would leave the cards on the remote answer for good
// (spec §6.6 step 5, terminal_override; P8a-2 R2). Reports are idempotent on the daemon,
// so the duplicate (should the first land too) is harmless. Never rejects.
function detachReport($, cfg, id, outcome) {
  const args = ['report', id, outcome.state]
  if (outcome.hook) args.push('--hook', JSON.stringify(outcome.hook))
  args.push('--detach')
  return ask($, cfg, args, DETACH_TIMEOUT_MS).then((r) => {
    if (r.exitCode !== 0) log($, 'report --detach exit ' + r.exitCode + ' ' + stderrCode(r))
  }, () => log($, 'report --detach failed'))
}

// detachReportByToolUse is detachReport for a row whose id the mod never learned: `pdx ask begin` had not replied when the person
// answered, so there is no id — but begin may still open the row, and a remote client may answer it before the daemon hears of
// the terminal's answer (#1848). The detached process reports by (session, tool use) and keeps asking for up to 45 s while the
// daemon has no row yet (begin's own restart grace is 30 s); `since` is the time taken BEFORE begin was called, so a row of the
// same tool use from before it is never the one reported. Never rejects.
function detachReportByToolUse($, cfg, sid, toolUseId, since, outcome) {
  const args = ['report', outcome.state, '--session', sid, '--tool-use', toolUseId, '--since', String(since)]
  if (outcome.hook) args.push('--hook', JSON.stringify(outcome.hook))
  args.push('--detach')
  return ask($, cfg, args, DETACH_TIMEOUT_MS).then((r) => {
    if (r.exitCode !== 0) log($, 'report --detach (by tool use) exit ' + r.exitCode + ' ' + stderrCode(r))
  }, () => log($, 'report --detach (by tool use) failed'))
}

// reportSettled reports, waits at most SETTLE_MS, and detaches the report when it has
// not finished by then. Never rejects.
async function reportSettled($, cfg, next, id, outcome) {
  let done = false
  await settle($, next, report($, cfg, id, outcome).then(() => { done = true }))
  if (!done) await detachReport($, cfg, id, outcome)
}

// settle waits for `work` (begin's answer, the report) at most SETTLE_MS, and less when
// the dispatch is abandoned (next.signal: the person interrupted). Never rejects; a sleep
// the host refuses ends the wait at once.
async function settle($, next, work) {
  const cap = Promise.resolve().then(() => $.clock.sleep(SETTLE_MS, { signal: next.signal })).catch(() => {})
  await Promise.race([work.catch(() => {}), cap])
}

// remoteSide keeps a card open for the dialog until there is a remote answer, the dialog
// settles, or the dispatch is abandoned. It returns what the terminal side needs to report —
// `id`, the row to report on ('' = none); `begin`, the begin still in flight (else null) and
// `since`, taken before the first begin since the last known id; `earlier`, whether such a begin came before `begin` — and `done`, a promise of { who: 'remote' | 'remote-chat'
// | 'remote-end' } that never rejects. Once the dialog has settled it starts no pdx call.
function remoteSide($, e, cfg, sid, next, dialog) {
  const quit = new AbortController()
  const stop = () => quit.abort()
  const aborted = new Promise((res) => quit.signal.addEventListener('abort', res, { once: true }))
  if (next.signal) {
    if (next.signal.aborted) stop()
    else next.signal.addEventListener('abort', stop, { once: true })
  }
  dialog.then(stop)

  const side = { id: '', begin: null, since: 0, earlier: false, done: null }
  let step = 0
  // pause is false when the host refuses the sleep: without one there is no retrying, only spinning.
  const pause = async () => {
    const ms = RETRY_MS[Math.min(step++, RETRY_MS.length - 1)]
    const slept = Promise.resolve().then(() => $.clock.sleep(ms, { signal: quit.signal })).then(() => true, () => false)
    return Promise.race([slept, aborted.then(() => false)])
  }
  const end = { who: 'remote-end' }

  const run = async () => {
    let waitOn = ''
    while (!quit.signal.aborted) {
      if (!waitOn) {
        // Taken before the first begin whose row id is not known yet (a begin whose reply was lost may have opened it): a report by tool use only looks at rows created after it. It is compared with the
        // daemon's wall clock (created_at is time.Now in epoch ms), so it is the real clock, not the engine's: that one is
        // another clock domain and may be ahead (never a 404 to the end) or behind (no filter at all), as register.js notes.
        side.earlier = !!side.since // an earlier begin may have opened a row this mod never learned of
        if (!side.since) side.since = Date.now()
        side.begin = (async () => ask($, cfg, ['begin', '--session', String(sid || ''), '--tool-use', String(e.tool_use_id || ''), '--kind', 'hook_ask',
          '--payload', JSON.stringify({ questions: e.questions })], CALL_TIMEOUT_MS))()
          .then((r) => ({ who: 'begin', r }), () => ({ who: 'begin-error' }))
        const b = await side.begin
        if (quit.signal.aborted) break // the terminal side reports this begin's row
        side.begin = null
        waitOn = openedId(b)
        if (waitOn) { side.id = waitOn; side.since = 0; continue }
        log($, beginFailure(b) + ': native dialog only')
        // 21 (a daemon without /api/ask) and 2 (an argv this pdx does not take) stay so.
        if (b.who === 'begin' && (b.r.exitCode === 21 || b.r.exitCode === 2)) break
      } else {
        let r = null
        try { r = await ask($, cfg, ['wait', waitOn], WAIT_TIMEOUT_MS) } catch {}
        if (quit.signal.aborted) break
        const out = r && r.exitCode === 0 ? parse(r.stdout) : null
        const state = isObject(out) ? out.state : ''
        if (state === 'still_open') { step = 0; continue } // another bounded round; the dialog stays up
        if (state === 'answered_remote') {
          const answers = isObject(out.hook) && out.hook.answers
          if (answersFit(e.questions, answers)) return { who: 'remote', answers }
          // No answers, but the person replied in words (the daemon never sends both).
          const message = isObject(out.hook) && out.hook.message
          if (!answers && typeof message === 'string' && message) return { who: 'remote-chat', message }
          // The remote side ends: another begin would be handed this answered row again. It stays the one to report on
          // (the terminal's answer overrides it).
          log($, 'answered_remote does not fit the questions')
          break
        } else if (state === 'closed') {
          log($, 'closed ' + out.reason)
          side.id = ''
          // abandoned (the lease lapsed) and not_found (a reset team.db) are reopened; any other close was meant.
          if (out.reason !== 'abandoned' && out.reason !== 'not_found') break
          waitOn = ''
        } else {
          // A failed or unreadable round: the row may still be open, or answered — ask the same id again.
          log($, !r ? 'wait failed' : r.exitCode !== 0 ? 'wait exit ' + r.exitCode + ' ' + stderrCode(r) : 'wait unreadable')
        }
      }
      if (!await pause()) break
    }
    return end
  }
  side.done = run().catch(() => end)
  return side
}

// native returns the native outcome as the hook's answer: the result object as it came
// (so core uses its own messages verbatim), or — when next(e) rejected — the same
// rejection, which the .catch below replays (nothing runs twice).
function native(n) {
  if (n.who === 'native') return n.r
  throw n.err
}

export function register(on) {
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    // A subagent's question is not relayed in v1 (coordinator decision): its dialog shows
    // in the same terminal, but the row would name the wrong conversation.
    if (e.agentId) return next(e)
    // Headless (claude -p) has no dialog to race; a worker's questions are Nexen's (spec §6.6).
    if ((await $.session.surfaces()).length === 0) return next(e)

    const dialog = next(e).then((r) => ({ who: 'native', r }), (err) => ({ who: 'native-error', err }))

    const cfg = await pdxConfig($)
    const sid = await $.session.id()
    const side = remoteSide($, e, cfg, sid, next, dialog)

    const w = await Promise.race([dialog, side.done])
    if (w.who === 'remote') {
      // Step 4: returning with next(e) pending closes the native dialog (M24 P-B).
      return { result: { questions: e.questions, answers: w.answers } }
    }
    if (w.who === 'remote-chat') {
      // As for an answer, the daemon holds the outcome: nothing to report. `deny` closes the
      // native dialog and the model reads the reply as the tool's error result.
      return { deny: CHAT_PREFIX + '\n\n' + w.message }
    }
    // The terminal settled it, or the remote side is over and the dialog runs on alone.
    const n = w.who === 'remote-end' ? await dialog : w
    const outcome = nativeOutcome(n)
    const begin = side.begin
    if (begin) {
      // The person answered (or dismissed) before the daemon replied to begin: the native
      // outcome stands. A row begin does open is told, within SETTLE_MS or detached.
      // A begin still out after SETTLE_MS (a daemon busy or restarting) has its row reported
      // by the tool use, detached (#1848); a row nobody reports is abandoned when its lease lapses.
      let opened = '', reported = false, answered = false
      await settle($, next, begin.then((b) => {
        answered = true
        opened = openedId(b)
        if (!opened) { reported = true; return undefined }
        return report($, cfg, opened, outcome).then(() => { reported = true })
      }))
      if (opened && !reported) await detachReport($, cfg, opened, outcome)
      // Begin has not replied at all: the row may still open (a daemon busy or restarting, the CLI waits up to 30 s) and a remote
      // client may answer it first. Without an id the report goes by the tool use (#1848). The same when it did reply without an
      // id but an earlier one may have opened the row (#4634).
      else if ((!answered || (!opened && side.earlier)) && sid && e.tool_use_id) await detachReportByToolUse($, cfg, String(sid), String(e.tool_use_id), side.since, outcome)
    } else if (side.id) {
      // Step 3 / 6 (and step 5: if a remote decide won the CAS meanwhile, the daemon
      // records terminal_override — the terminal's answer still stands).
      await reportSettled($, cfg, next, side.id, outcome)
    }
    return native(n)
  }).catch(($, e, next) => next(e)) // any failure of ours: the engine's own dialog, as without the mod (replayed, never run twice)
}
