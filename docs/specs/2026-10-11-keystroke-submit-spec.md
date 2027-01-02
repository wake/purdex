# Deck / chat send by typing into Claude Code (Mac and iOS) — spec (draft 2026-10-11)

## 1. User decision (2026-10-11, do not reopen)
Both apps send a deck / chat message **by putting it into the Claude Code TUI and pressing Enter**, so Claude Code's own queue
handles a busy session (the message is queued and read mid-turn, as when typing in the terminal). Reasons given: (1) with the mod
route a message can be stuck in our pipeline when the daemon is interrupted; Claude Code's queue should own it, and mid-turn
insertion comes with it; (2) with the mod route the deck and the terminal do not show the same thing (a message held by the App or
handed to the mod never appears in the terminal's queue) — typing makes the terminal show exactly what the deck sent. This **reverses U3 plan rev 4** (which removed the keystroke route because external checks + Enter cannot be atomic with
Claude Code's state); the residual risks of §5 are accepted by the user.

## 2. Facts (measured 2026-10-11)
- iOS already types: `POST /api/sessions/{code}/send-keys {keys, expected_tmux_instance}` (body, then `\r`, 150 ms apart), with
  client-side sanitising (tabs→spaces, control chars stripped, 4000 bytes, leading `/` `!` refused, trailing `@token` padded, LF via
  Ctrl-J, no bracketed paste because Claude Code wraps pastes as `<pasted_content>`), blocked while the agent is `waiting`; no
  dialog / input-empty / text-landed checks. Daemon side: generation guard only (`SendKeysIfInstance`), no owner / mode / mutex.
- Mac sends through the mod (`POST /api/conversations/claude/{sid}/submit` → `$.prompt.submit`), which refuses mid-turn (`busy`) and
  makes the App hold the message until idle.
- The mod API offers `$.prompt.read() → {text, cursor}` (the unsent draft in the TUI input) and
  `$.prompt.fill({text, mode: replace|append|insert}) → {isFilled, refusal?: 'no_composer'|'dialog', text, cursor}`; **fill refuses
  while a dialog is open** and puts text in without going through key parsing (no `/` `!` `@` completion, no paste wrapping).
- Claude Code keys: Enter = submit (queues while busy), `ctrl+x enter` = queueSubmit, `ctrl+enter` / `ctrl+x ctrl+s` = sendNow,
  `ctrl+j` = newline; Up on an empty input pops the queued items into the input (`popAll`, written to the transcript).
- B-read (#2619) puts Claude Code's queued prompts in `header.queued`; the transcript shows the delivered prompt
  (`promptSource: "queued"` / `queued_command`).
- **Step 0 measurement (2026-10-11, Claude Code 2.1.296, Haiku, isolated tmux):** mid-turn `$.prompt.read` returns in 0 ms and
  `$.prompt.fill` in 5–10 ms (no blocking, unlike `submit`); `fill` keeps newlines and trailing spaces and `read` right after returns
  the same string; Enter after a mid-turn fill → `queue-operation enqueue`, then `remove` 13 ms after the next `tool_result` (read
  mid-turn; the model acknowledged it); the TUI shows "Press up to edit queued messages" / "ctrl+x ctrl+s to send now";
  `#{alternate_on} #{pane_in_mode}` = `0 0` (main screen); Up on an empty input with two queued items pops **both**, joined by a
  single `\n`, each item's trailing whitespace trimmed (transcript: one `popAll` per item, same timestamp); Up on an empty input with
  an empty queue **recalls the previous prompt from history**. Refusal values per the type declarations: `'no_composer' | 'dialog'`
  (a hook's own refusal has none: `isFilled:false` without `refusal` = unknown); the dialog refusal was not exercised. Not measured:
  whether Up pops queued peer / task-notification items; Up mid-turn with an empty queue. `C-u` clears only the current line of a
  multi-line input — clearing uses `fill('')`. A bare `sleep N` is blocked by the harness (use another long command in tests).

## 3. Design — one daemon endpoint, used by both apps
`POST /api/sessions/{code}/submit {text, client_msg_id, expected_tmux_instance}` (device-allowed like send-keys). In order:
1. Per-session lock (one submit / recall / interrupt at a time per pane).
2. `client_msg_id` ledger (at-most-once): a seen id returns its recorded outcome, never types again.
3. Sanitise (iOS rules, moved to the daemon; the apps keep a copy for instant feedback).
4. Generation guard (`expected_tmux_instance`), pane exists, agent is Claude Code; the agent is not `waiting` (a question /
   permission is open → `409 waiting`).
5. **With a mod owner (normal case):** `$.prompt.read` must be empty (else `409 input_not_empty` — never mix with a draft someone is
   typing in the terminal); `$.prompt.fill({text, mode:'replace'})` must return `isFilled` with `text` equal to ours (`refusal:
   dialog` → `409 dialog_open`; a returned text that differs is never cleared by the mod — an empty one is `409 fill_mismatch`, any other is
   cleared only if the composer holds exactly ours, else `409 text_left_in_terminal`); a second zero-length check immediately before Enter (`read` must succeed, whole, and still equal ours; a failed or
   unanswered read presses nothing either: `409 stale`, or `409 text_left_in_terminal` when the composer cannot be cleared of
   exactly our text); that read gets at most 600 ms
   (shorter than the mod's 700 ms result resend, so a resent old snapshot never decides) and never past 1.5 s from the fill
   report, and the 1.5 s is checked again after it, before the `entering` mark; the light read again; then Enter through
   tmux (`send-keys Enter` under the generation `if-shell` guard). **Without a mod:** fall back to today's iOS literal typing (status
   not waiting, generation guard), marked `mode: "keys"` in the answer: the text alone (LF bytes kept), a 150 ms settle, the light read
   once more (not `idle` → no Enter, `text_left_in_terminal`), then the Enter as its own guarded send (see §5, measured K-1c).
6. Answer `{outcome: handed | refused(reason) | unknown, mode: fill|keys}`. After Enter the message belongs to Claude Code: a lost
   answer is `unknown` and is **never** retyped automatically.

## 4. What the deck shows
- Sent → **pending** (the previous user-block style, user 2026-10-11) until accepted. Pending sources: our in-flight request, then
  `header.queued` (Claude Code queued it while busy). **Accepted** = the user item appears in the transcript (current user-block
  style, slightly dimmer). Idle sessions go straight to the transcript.
- `unknown` / nothing seen 10 s after `handed` → 「可能已送出，請看紀錄」, no automatic retry.
- The App-side "wait for idle" queue (#2617 ledger) is removed. **Send buffer (user 2026-10-11, Mac and iOS alike):** a sent
  message is held 1.5 s in the App, drawn as pending (visible — iOS's old 3 s buffer was invisible); clicking it in that window
  puts it back in the input and nothing is sent (only that message). After 1.5 s it goes to `/submit`. Idle session → it runs at
  once and cannot be taken back; queued → Up on an empty input **or clicking the queued message** takes it back via `/recall`.
- Taking back queued messages returns **all** of them (Claude Code pops all at once, as Up in the terminal does), one per line.
  Clicking with a draft in the input puts the recalled text first, then a newline, then the draft (nothing is lost); Up acts only
  on an empty input.
- **Recall (Up on an empty deck input) / undo of a pending message:** `POST /api/sessions/{code}/recall` under the same lock.
  Before Up: needs `$.prompt.read` empty and `header.queued` non-empty, all items user-sent, task notifications aside (they stay queued on Up; a peer text or another harness item → `recall_unsupported`; so does any hidden item when the queue may be missing rows.
  A notice is told by its opening tag, so a message the person types that opens the same way counts as one); the join of
  the items (each trailing-whitespace trimmed, joined by one `\n`; Claude Code pops **all** items at once) must fit
  `promptq.MaxTextBytes` and no item may sit at the feed's 2000-rune cap (it may have been cut), else `409 recall_too_long`
  (nothing pressed). While the queue still shows a row the last successful recall brought back (the
  transcript lags; kept 30 s) → `429 busy`, nothing pressed. Up, then (on a deadline detached from the request) read every `recallSettle` until the input has text or the
  1 s read budget has passed (the last read is at or after the budget).
  - Read **equals** the join exactly (and not truncated) → `clear_if(that text)` → `200 {text}`. clear_if refused: read once
    more; empty → `200 {text}`; still equal → `409 input_not_cleared` (no text); anything else / read error → `unknown` `clear_unknown`.
  - Any other non-empty read (a draft typed meanwhile, history, a cut text) → `409 recall_mismatch`: no clear, no text; the
    terminal is left as it is.
  - Nothing read within the budget → `200 {outcome:unknown, reason:recall_empty}` (the turn may have taken the queue, or the TUI
    may still draw it); read error after Up → `unknown` `read_failed` (the same 200 convention as `/submit`'s unknown).
  - `client_msg_id` is required (empty or malformed → `400 bad_client_msg_id`, nothing read or pressed). Every answer after Up is
    recorded under `session code + tmux instance + client_msg_id` and replayed before the owner is resolved: at most one Up per
    id, a repeat gets the same answer even if the owner can no longer be resolved, another session reusing an id never sees it.
- Interrupt: unchanged (mod `$.turn.abort` where present, else Esc).

## 5. Accepted residual risks (from U3 review rounds 1–4)
- The last `read` and the Enter are not atomic: what is typed in the terminal in that very short gap goes out with the Enter.
- A dialog opening in the moment between the last check and Enter (Enter then acts on the dialog). Minimised by fill's dialog
  refusal and the immediate re-check; cannot be made atomic.
- A background task / scheduled wake-up starting a turn: the message simply queues (now the intended behaviour).
- Someone typing in the terminal at the same moment: `input_not_empty` refuses instead of mixing.
- `read -> fill` and `read -> clear_if` are not atomic: a person typing in the terminal in that instant can be overwritten (fill) or
  have their draft cleared (clear_if compares first, but the write follows the read). Minimised by doing the read and the write back to back in one mod job;
  cannot be removed.
- A cleanup (`clear_if` / `ClearFilled`) clears the composer when it still equals our text: a person who typed exactly the
  same text in that moment would lose it (accepted, negligible).
- Sessions without the mod (keys mode): blind typing, allowed only when the light is `idle` and no mod owner was seen for 10 s;
  the light is read again right before the text and once more before the Enter, and the text and the Enter are two guarded `send-keys`
  calls 150 ms apart (K-1c, below). Residual risks:
  there is no dialog detection (only the light), a draft already in the composer would be prefixed to our text, and with Claude
  Code's vim mode the text would be read as normal-mode commands.
- The Enter goes out even if the client disconnected after the fill was accepted: sending beats leaving our text behind in the
  composer. The answer is lost, the ledger keeps `handed`, and a repeat of the id is answered from it.
- The mod's owner stream carries no frame id or pid, so the pane that did the fill cannot be compared with the pane that gets the
  Enter. Instead the route refuses (`409 ambiguous_pane`) when more than one live Claude Code pane has the session id, and
  (`409 pane_mismatch`) when that one pane is not the resolved owner's.
- Trailing backslashes: Claude Code reads `\` + Enter as a newline, so text ending in any run of `\` gets one space appended (any trailing backslash run → one space, both paths; measured 2026-10-11, CC 2.1.296).
- Every non-2xx answer is `{outcome?, reason, error}` (`reason` = `error` = the code), so the apps parse one shape.
- Keys mode: **measured 2026-10-11 on Claude Code 2.1.296 (K-1c, isolated tmux server)**. Text and Enter in ONE `send-keys` call
  (as K-1a-2 first shipped it) is read as a paste and the Enter is swallowed: single lines of 10 and 50 chars submit, 90, 200 and
  600 chars never do (3/3 each), and a three-line text is swallowed even with short lines. Written as two calls the Enter submits at
  every settle from 0 ms (just the process-spawn gap) to 400 ms, for 10 to 2000 chars, 3/3 each. So keys mode is: text alone, settle
  150 ms (`typedTuning.keysSettle`; iOS uses the same 150 ms), light read again, Enter as its own guarded send. Consequences: the
  all-or-nothing property is gone. A guard refusal of the TEXT call typed nothing (clean refusal); anything after it (light no longer
  idle, a refusal or error on the Enter) leaves the text unsent in the terminal: `409 text_left_in_terminal`, id unknown, never retyped.
  Multi-line: LF bytes (0x0a, `send-keys -H 0a`, same byte as Ctrl-J) stay newlines in the composer and one Enter submits; `-l`, `C-j`,
  backslash+Enter, Alt-Enter and bracketed paste do too, `S-Enter` does not (tmux sends a plain CR, early submit). The reported
  "lines arrive joined" was not reproduced. Trailing backslashes: runs of 1, 2 and 3 all keep the Enter from submitting until a space
  follows, so both the fill and the keys path pad any trailing `\` run with one space, once, at the shared normalisation (measured 2026-10-11, CC 2.1.296). Trailing `@token`
  submitted fine with and without the space; the padding stays as a precaution.
- A replayed `client_msg_id` is answered from the ledger before the session is checked; ids are client UUIDs, so another session
  reusing one is not expected (not bound to the session code). (`/submit` only; the recall ledger is session-bound.)
- Recall: a mismatch (a draft typed during the recall, or history recalled because the turn took the queue) leaves the text in
  the TUI input; the deck tells the user to look at the terminal.

## 6. Phases
- K-1 daemon: `/submit` with lock, ledger, sanitise, guards, mod fill path, keys fallback; `/recall`. Tests with a fake mod and a
  tmux test server (`-L` label).
- K-2 Mac SPA: SessionInput sends via `/submit` (immediately), pending/accepted rendering from request + `header.queued` +
  transcript, Up → `/recall`, remove the wait-for-idle ledger; mod `/conversations/.../submit` no longer used by the deck.
- K-3 iOS: Composer uses `/submit` instead of raw send-keys (keeps its buffer), pending/accepted, recall.
- Real-machine check before K-2/K-3 merge: busy session — message queues and is read mid-turn; Up recall returns it; a permission
  dialog open → `dialog_open`, nothing typed.
