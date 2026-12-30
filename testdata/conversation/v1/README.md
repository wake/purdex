# Conversation golden fixtures, v1

Test data for the conversation model of the daemon (`internal/convmodel`, spec
`docs/specs/2026-10-08-interface-u1-spec.md` §8.1). Each case is a Claude Code
transcript or a Codex rollout (`input.jsonl`), the model the daemon builds from it
(`expected.json`) and a hand-written list of facts about it (`facts.json`).

## For the Apps (iOS, Mac)

Fetch **only** these files, pinned by commit and checked against the sha256 in
`MANIFEST.json`:

| File | What |
|---|---|
| `MANIFEST.json` | the case list: `{"version": 1, "cases": [{name, source, cc_version, description, input, expected, facts, sha256{input, expected, facts}, children?: [{agent_id, input, expected, facts, sha256{input, expected, facts}}]}]}` |
| `<source>/<case>/expected.json` | `{"live": bool, "conversation": <wire form, spec §8.1>}`, pretty-printed, stable key order |
| `<source>/<case>/facts.json` | hand-written checks (format below) |
| `cc-transcript/<case>/children/<agentId>.expected.json` | `{"items": [<item>, …]}`: the items of a subagent's file (one pseudo-turn, what a parent step's `children` hold) |
| `cc-transcript/<case>/children/<agentId>.facts.json` | hand-written checks of the child (same format as `facts.json`, see "Child facts") |

`source` is `cc-transcript` or `codex-rollout`, and is the directory of the
case. A Codex case has a name starting with `codex-`, an empty `cc_version` and
no `children`.

Decode `expected.json` into your model and compare; use `facts.json` as an
independent check of your own reading of the rules. A case with subagent files
lists them under `children` in its MANIFEST entry; take their `expected` and
`facts` files, never the `input`. **Ignore unknown fields**
(`facts.json` may grow).
Times are integer milliseconds since the epoch. `key.host_id` is empty and
`key.session_id` is the fixed fixture id `00000000-0000-4000-8000-000000000001`.

**Do not fetch any `*.input.jsonl`** (`input.jsonl`, `children/*.input.jsonl`):
it is the daemon's own test input, scrubbed but still a transcript, and the
Apps have no use for it. The copy script should take `MANIFEST.json` and the
`expected` and `facts` files of every case and of every child listed in it,
and nothing else; `mod-events/<case>/` is reserved for U1-5.

## Changes the Apps must re-pin for (U3-0)

**Codex cases (P3a).** The MANIFEST now lists cases with `source: codex-rollout`. No Claude case file or sha256 changed.

- A check that compares the MANIFEST's case list with `render/turn-rows.json` must look only at the cases whose `source` is `cc-transcript`: the Codex cases have no turn rows yet.
- `key.provider` and `provider` are `codex`; `title` is always empty.
- **A turn without an end row** is `interrupted`, unless it is the last turn of a live session (`running`). Claude differs: closing a session makes its open turn `done`. It says only that no end was read, not why.
- `capabilities` is absent here; the daemon adds it when it serves the conversation (P3b).
- Known limits:
  - A `token_count` row that is written again after newer ones is counted again in `output_tokens`, and can make the rows after it count too much.
  - An image generated through the extension form (`image_gen.generation`) is not shown.
  - `settings.sandbox` comes from `sandbox_policy`. A rollout that has only `permission_profile` shows no sandbox.

**Codex conversations (P2).** Three things first. Everything below is a new member, so an older reader keeps working. A Claude conversation never carries these members (the `rollout` source included). No existing case file or sha256 changed: the Codex cases (above) show them in use.

| Member | Example | When it is absent, and how to read it |
|---|---|---|
| `step.diffs`, `step.omitted_diffs` | `"diffs":[{"path":"a.go","added":1,"removed":0,"exact":true,"hunks":[{"old_start":0,"old_lines":0,"new_start":1,"new_lines":1,"lines":["+package a"]}]},{"path":"b.go","added":0,"removed":2,"exact":true}],"omitted_diffs":3` (shortened: when `omitted_diffs` is present, `diffs` has exactly 50 entries) | A step that changed two or more files has `diffs`, each entry shaped like `diff`. Without `diffs`, read `diff`; without both, show only `summary`. Without `omitted_diffs`, every file is listed. |
| `step.subagent.state` | `"subagent":{"agent_id":"ag1","state":"running"}` | Use the step's own `status`. The values are `running`, `done`, `failed` and `interrupted`; treat an unknown value as absent. |
| `conversation.settings`, `header.settings` | `"settings":{"mode":"plan","approval":"on-request","sandbox":"read-only"}` | Show nothing. These are the agent's own raw strings, and each of the three can be missing on its own; do not show a value you do not know. |
| `header.usage.context` (the same in `conversation.usage`) | `"context":{"tokens":41200,"window":258400,"percent":15.9}` | Show nothing. With `tokens` and `window` but no `percent`, compute it yourself. |
| `header.usage.rate_limits` (the same in `conversation.usage`) | `"rate_limits":[{"kind":"7d","percent_used":12.5,"resets_at":1791378000000}]` | Show nothing. `kind` is `5h`, `7d`, `30d` or `other`; show an unknown `kind` as `other`, do not reject it. `resets_at` is in milliseconds. |
| `conversation.capabilities.source` value `rollout` | `"source":"rollout"` | Not applicable. With a source you do not know, go by the other members of the capabilities table; do not reject the conversation. |

The daemon also sends `header` on its own when only the usage or the settings changed (a `conversation.header` frame, or an increment whose `changes` is empty). Replace the `header` you hold with the new one as a whole; do not merge the two.

**#2396:** a plugin's own framed prompt ("The X plugin sent a message: …") is now a `user` item with source `peer` and `from {kind: "plugin", name}` (frame and footer removed, its own turn), and a row whose text starts with the peer wrapper is `peer` with `from.name` even without a peer origin - see the U1 spec §8.1 source table; case `plugin-submit` changed.

Additive members, so an older reader keeps working: `step.question {questions[{question, header?, multiple, options[{label, description?}]}], answers?[[string]]}`, `step.read {offset?, limit?}`, `step.search {where}`, `diff.created`, `system compacted detail.summary` (+ `truncated`). **Summaries changed text** (aligned with Collie's `summarizeToolInput`): a file tool's `summary` is now the whole `file_path`, white space (newlines too) collapses to one space and the line is cut at 200 characters with `…`; see the U1 spec §8.1 "Steps". New cases `ask-question` and `read-range`; `compact`, `denial-kinds`, `edit-write-multiedit`, `image-result`, `ios-c2-send-keys`, `ios-f3-ask-permission`, `output-caps` and `read-grep-glob-webfetch` have new `expected.json` bytes (MANIFEST sha256 updated).

## Layout

```
MANIFEST.json
README.md
cc-transcript/<case>/input.jsonl       scrubbed transcript (daemon test input only)
cc-transcript/<case>/expected.json     normalizer output; regenerated with -update
cc-transcript/<case>/facts.json        hand-written; never regenerated
cc-transcript/<case>/README.md         where it came from and what it covers (line 1 = MANIFEST description)
cc-transcript/<case>/children/<agentId>.input.jsonl      optional: a subagent file
cc-transcript/<case>/children/<agentId>.expected.json    its items ({"items": [...]}); regenerated with -update
cc-transcript/<case>/children/<agentId>.facts.json       hand-written; required for every child; never regenerated
codex-rollout/<case>/                  the same four files, from a synthetic Codex rollout
```

## facts.json

```json
{
  "live": false,
  "turns": 2,
  "per_turn": [
    {"id": "<turn id = the opening row's uuid>", "outcome": "done|interrupted|failed|running",
     "user_source": "user|queued|peer|slash|bash|task|scheduled|", "error_kind": "rate_limit"}
  ],
  "steps": [
    {"id": "toolu_…", "kind": "edit|execute|read|search|fetch|task|other",
     "status": "running|done|failed|denied", "denial": "user-rejected"}
  ],
  "outputs": [
    {"step": "toolu_…", "total_lines": 1200, "total_bytes": 21599, "keep": "tail", "truncated": true}
  ],
  "shapes": ["queued_absorbed"]
}
```

- `live` is whether the session is still live: `false` closes the last open
  turn as `done` (`SetLive(false)`); `expected.json` is made the same way.
- `per_turn` lists every turn in order; `user_source` is the source of the
  turn's first user item (empty when it has none); `error_kind` only for a
  failed turn.
- `steps` lists **every** step in order of appearance; `denial` only when
  denied.
- `outputs` must list every output that is truncated (a non-truncated one may
  be listed too); `total_*` count the whole text, `keep` is the end kept and exists only for a truncated output (the wire omits it otherwise, and so does facts).
- `shapes` declares the rule shapes the case demonstrates that the structured
  part cannot show. `TestFixtures_CoverRuleShapes` unions them with the shapes
  it derives from `steps`, `outputs` and `per_turn` (every denial value, a
  failed step, execute `keep: tail`, read `keep: head`, every `user_source`)
  and fails naming any missing one. Declared shapes: `queued_prompt_row`,
  `queued_absorbed`, `interrupted_marker`, `interrupted_refusal`,
  `interrupted_killed`, `failed_api_error`; a declared shape needs evidence in
  the structured part where there can be (a queued turn, an interrupted turn,
  a failed turn with `error_kind`). `resumed` is exempt until the transcript
  shows it (M-U1-4-a).
- Write `facts.json` by **reading `input.jsonl`**, not by looking at
  `expected.json` or the normalizer output. If a fact and the normalizer
  disagree, decide by reading the row: a wrong fact is fixed, a wrong
  normalizer is reported.

### Child facts

`children/<agentId>.facts.json` has the same shape and is checked the same way
(`TestFacts`, against `NormalizeSubagent`, independently of the child's
`expected.json`), with these differences: the file is one pseudo-turn, so
`turns` is 1 and `per_turn[0].id` is the id of its first user item (the brief
the parent gave, `user_source: task`: the first prompt row of a subagent file
is `source: task`); `per_turn[0].outcome` and `live` are **not checked** (a
child has no outcome of its own and is always read as live: a call without a
result is `running`), so write the outcome the transcript shows. `steps` and
`outputs` are as above.

## Scrubbing

`input.jsonl` files come from `internal/convmodel/ccnorm/cmd/scrubfixture`
(rules in package `scrub`): it keeps the rows and fields the normalizer reads
(`ccnorm.ReadFields`) plus `cwd`, `sessionId`, `session_id`, `gitBranch` and
`version`, rewrites the identity (`cwd` → `/work/fixture`, session ids → the
fixed uuid, `gitBranch` → `main`), maps home and temp paths to `/work/…`, hides
the account name, e-mail addresses, tailnet addresses and secret-shaped
strings, rewrites pdx peer addresses (`<recording host>/<name>`) to `host/fixture-peer`,
any other bare recording-host name to `host`, and peer sockets
(`uds:<path>/<digits>.sock`) to `uds:/work/tmp/cc-socks/1.sock`, and replaces every image's base64 data by a 1x1 PNG. **After
scrubbing, an image placeholder's `bytes` is the size of that tiny PNG (70 bytes),
not of the original.** Message text is kept as recorded, so only record
throwaway prompts. Output is deterministic and scrubbing it again changes
nothing. `TestFixtures_NoPrivateData` refuses a home path, a tailnet address, an
e-mail address, a pdx peer address or socket other than the scrubbed forms, a
secret-shaped string or a 32+ character token (outside image data) in any file
here.

The Codex inputs do not go through it: they are written by hand, never taken
from a recorded rollout.

## Adding a case

For a Codex case, write `codex-rollout/codex-<case>/input.jsonl` by hand (no
recorded text, path, name or id), then go on from step 3.

1. Record a session (a throwaway tmux session in a scratch directory, prompts
   written for the fixture) and take its transcript, `~/.claude/projects/<dir>/<sid>.jsonl`.
   A subagent's own file is `<sid>/subagents/agent-<agentId>.jsonl`.
2. Scrub it, from the repo root:

   ```
   go run ./internal/convmodel/ccnorm/cmd/scrubfixture -in <raw>.jsonl \
     -out testdata/conversation/v1/cc-transcript/<case>/input.jsonl \
     -home "$HOME" -user "$(id -un)"
   ```

   For a subagent file write `…/<case>/children/<agentId>.input.jsonl`.
3. Hand-write, in the same directory: `README.md` (line 1 is the MANIFEST
   description; how it was recorded, what it covers, `live`), and `facts.json`
   (format above) by reading the scrubbed input.
4. Run `go test ./internal/convmodel/ccnorm -run TestGolden -update`. It
   rewrites `expected.json` (and `children/*.expected.json`) of every case
   directory and rebuilds `MANIFEST.json` (cases sorted by name; `description`
   from a one-line `DESCRIPTION` file if present, else line 1 of `README.md`;
   `cc_version` from the first row with a `version`; sha256 of every file,
   children's `input`, `expected` and `facts` included). `facts.json` and
   `children/*.facts.json` are never touched (each child needs its own,
   hand-written beforehand). Tests run in file order, so the first `-update`
   run can still show the old state in `TestFacts` and `TestFixtures_NoPrivateData`:
   run again without `-update`.
5. Run `go test ./internal/convmodel/...`. `TestFacts` must pass **without**
   changing `facts.json` to match; read `expected.json` once for sense.

To check the scrubber against the raw transcripts (it is also covered by a
built-in sample): `PDX_RAW_TRANSCRIPTS=<dir of raw .jsonl> go test ./internal/convmodel/ccnorm -run TestScrubber_KeepsEveryReadField`.

## Tests

`TestGolden` (input → expected.json byte for byte, `Validate`),
`TestManifest_Sha256Match`, `TestFacts`, `TestFixtures_NoPrivateData`,
`TestFixtures_CoverRuleShapes`, `TestScrubber_KeepsEveryReadField` — all in
`internal/convmodel/ccnorm`, for both sources (the last two look only at the
`cc-transcript` cases). After a change in `internal/convmodel/cxnorm` run
`./internal/convmodel/...`: its golden cases are tested there.

## Cases

The three `ios-*` cases are scrubbed from the iOS samples (Claude Code
2.1.292). `api-error`, `denial-kinds`, `source-kinds` and `output-caps` are
**synthetic**, built from the M-U1-7 shapes for rule shapes a recording cannot
reliably provoke; their READMEs say so. Every `codex-*` case is synthetic, in
the shapes of Codex 0.180.0, except that its ids are plain names
(`session-1`, `agent-parser`) where Codex writes UUIDs.
