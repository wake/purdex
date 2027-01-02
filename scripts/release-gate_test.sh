#!/bin/sh
# Test for scripts/release-gate.sh: the gate sends every release task for one commit, from a clean clone of the remote, and says in one table
# what happened to each. The remote is a local repository and pdx is a stand-in that records how it is called.
set -eu

script_dir=$(cd "$(dirname "$0")" && pwd)
gate="$script_dir/release-gate.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }
has() { echo "$1" | grep -q -- "$2" || fail "$3: wanted '$2' in: $1"; }
hasnt() { echo "$1" | grep -q -- "$2" && fail "$3: did not want '$2' in: $1" || true; }

[ -f "$gate" ] || fail "$gate does not exist"
command -v jq >/dev/null || { echo "ok (skipped: jq is not installed)"; exit 0; }

g() { d=$1; shift; git -C "$d" -c user.email=t@t -c user.name=t -c commit.gpgsign=false "$@" >/dev/null 2>&1; }

# a remote with one commit, and a second one for the "a new cut" case
remote="$tmp/remote"
git init -q -b main "$remote"
echo one > "$remote/a.txt"
g "$remote" add -A; g "$remote" commit -q -m one
c1=$(git -C "$remote" rev-parse HEAD)

# pdx stand-in: logs "<cwd> <args>", answers a JSON report per task; FAKE_RC_<task> (with dashes as _) sets the exit code, FAKE_CACHE names a
# task answered from the cache, FAKE_NOREPORT names a task that prints nothing
cat > "$tmp/pdx" <<'EOF'
#!/bin/sh
echo "$(pwd) $*" >> "$FAKE_LOG"
[ "$1" = test ] || exit 9
task=$2
var=FAKE_RC_$(echo "$task" | tr '-' '_')
rc=$(eval "echo \${$var:-0}")
[ "${FAKE_NOREPORT:-}" = "$task" ] && { echo "pdx test: no host that holds the labels can take $task right now, queued anyway: air26 (off)" >&2; echo "pdx test: wwd did not answer; do not resend" >&2; exit 3; }
# a job that was cancelled while it was queued ran nowhere (#4724); and a report whose members are not what they should be
[ "${FAKE_CANCELLED:-}" = "$task" ] && { printf '{"id":"job-%s","task":"%s","state":"cancelled","exit":null,"host":"","cache_hit":false,"duration_s":0}\n' "$task" "$task"; exit 130; }
[ "${FAKE_ODD:-}" = "$task" ] && { printf '{"id":"\\u0000","task":"%s","state":"failed","exit":"","host":"two * words-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","duration_s":"soon"}\n' "$task"; exit 1; }
[ "${FAKE_BLANK:-}" = "$task" ] && { printf '{"id":"\\u0000","task":"%s","state":"succeeded","exit":0,"host":" ","cache_hit":false,"duration_s":1}\n' "$task"; exit 0; }
cache=false; [ "${FAKE_CACHE:-}" = "$task" ] && cache=true
state=succeeded; [ "$rc" != 0 ] && state=failed
[ -n "${FAKE_MOVE_TO:-}" ] && [ "$task" = go-all ] && git checkout -q --detach "$FAKE_MOVE_TO"
# reports that a gate must not read as a pass although pdx exited 0
[ "${FAKE_EMPTY:-}" = "$task" ] && { echo '{}'; exit 0; }
[ "${FAKE_BADSTATE:-}" = "$task" ] && state=failed
[ "${FAKE_WRONGTASK:-}" = "$task" ] && task=another-task
host='"host":"air26",'; [ "${FAKE_NOHOST:-}" = "$task" ] && host=''
printf '{"id":"job-%s","task":"%s","state":"%s","exit":%s,%s"cache_hit":%s,"duration_s":12.7}\n' "$task" "$task" "$state" "$rc" "$host" "$cache"
exit "$rc"
EOF
chmod +x "$tmp/pdx"

clone="$tmp/gate-clone"
run() { # run <args...>: the gate with the stand-in; sets out and rc
	: > "$tmp/log"
	set +e
	out=$(FAKE_LOG="$tmp/log" sh "$gate" --pdx "$tmp/pdx" --clone "$clone" --remote "$remote" "$@" 2>&1)
	rc=$?
	set -e
}
ALL="go-all spa-full tsc-force tsc-electron e2e lint spa-lint wwd-linux wwd-linux-vet wwd-scripts-mysql wwd-scripts-c2 wwd-scripts-c2-stub wwd-scripts-deploy wwd-scripts-gate"
NALL=$(set -- $ALL; echo $#)  # the gate's task count, so adding a task does not mean hunting the number down here

# 1. all pass: exit 0, every task sent from the clone at the commit, one row each
export FAKE_CACHE=lint
run "$c1"
[ "$rc" = 0 ] || fail "all pass: exit $rc: $out"
for t in $ALL; do
	grep -q " test $t --json\$" "$tmp/log" || fail "task $t was not sent: $(cat "$tmp/log")"
	has "$out" "$t" "table row of $t"
done
hasnt "$(cat "$tmp/log")" "mod-all" "mod-all is not sent without --mod"
hasnt "$(cat "$tmp/log")" "mod-hooks" "mod-hooks is not sent without --mod"
hasnt "$out" "mod-hooks" "no row for mod-hooks without --mod"
grep -q "^$clone test" "$tmp/log" || fail "pdx must run in the gate clone: $(cat "$tmp/log")"
[ "$(git -C "$clone" rev-parse HEAD)" = "$c1" ] || fail "the clone is not at the commit"
[ "$(git -C "$clone" remote get-url origin)" = "$remote" ] || fail "the clone's origin is not the remote"
has "$out" "job-go-all" "the job id is in the table"
has "$out" "air26" "the host is in the table"
echo "$out" | grep "lint" | grep -q "cache" || fail "the cache hit of lint is not marked: $out"
echo "$out" | grep "go-all" | grep -q "cache" && fail "go-all ran and must not be marked as cache: $out"
has "$out" "$NALL passed" "the summary counts"
has "$out" "1 from cache" "the summary counts the cache"
unset FAKE_CACHE

# 2. a task that fails: exit 1, marked
export FAKE_RC_spa_full=1
run "$c1"
unset FAKE_RC_spa_full
[ "$rc" = 1 ] || fail "a failed task: exit $rc"
echo "$out" | grep "spa-full" | grep -q "FAIL" || fail "spa-full must be marked FAIL: $out"
has "$out" "1 failed" "failure count"

# 3. a task with no report (pdx died): a failure, not a pass
export FAKE_NOREPORT=e2e
run "$c1"
unset FAKE_NOREPORT
[ "$rc" = 1 ] || fail "no report: exit $rc"
echo "$out" | grep "e2e" | grep -q "FAIL" || fail "a task with no report must be marked FAIL: $out"
has "$out" "no report" "the reason"
has "$out" "do not resend" "what pdx said at the end, not the note before it"

# 3b. a cancelled job, or a report with empty or odd members: its row reads FAIL and every other row is still printed (#4724)
for bad in FAKE_CANCELLED FAKE_ODD FAKE_BLANK; do
	export "$bad=go-all"
	run "$c1"
	unset "$bad"
	hasnt "$out" "unbound variable" "$bad"
	[ "$rc" = 1 ] || fail "$bad: exit $rc, want 1: $out"
	case "$bad" in
	FAKE_CANCELLED) want="go-all FAIL - - job-go-all ran 0" ;;
	FAKE_ODD) want="go-all FAIL - two_words-xxxxxxxxxxxxxxxxxxxxxxxxxxxx _ ran -" ;;
	FAKE_BLANK) want="go-all FAIL 0 _ _ ran report is not a success of go-all" ;;
	esac
	[ "$(echo "$out" | grep "^go-all " | tr -s ' ')" = "$want" ] || fail "$bad: want the row '$want': $out"
	[ "$(echo "$out" | grep -c " pass ")" = "$((NALL - 1))" ] || fail "$bad: the other rows must be printed: $out"
	has "$out" "$((NALL - 1)) passed (0 from cache), 1 failed" "$bad: the summary"
done

# 4. --skip: not sent, written as skipped (never as a pass); everything else passing is incomplete (3), a failure is still 1
run --skip wwd-linux --skip wwd-linux-vet "$c1"
[ "$rc" = 3 ] || fail "skips: exit $rc, want 3 (incomplete): $out"
grep -q "wwd-linux" "$tmp/log" && fail "a skipped task was sent: $(cat "$tmp/log")"
echo "$out" | grep "wwd-linux-vet" | grep -q "跳過" || fail "a skipped task must say 跳過: $out"
has "$out" "$((NALL - 2)) passed" "skipped tasks are not counted as passed"
has "$out" "2 skipped" "skip count"
has "$out" "INCOMPLETE" "the table says the gate is not whole"
export FAKE_RC_lint=1
run --skip wwd-linux "$c1"
unset FAKE_RC_lint
[ "$rc" = 1 ] || fail "a failure beats a skip: exit $rc"
run --skip no-such-task "$c1"
[ "$rc" = 2 ] || fail "an unknown --skip task: exit $rc"
# a task that is not part of this run cannot be skipped: it would vanish from the table and the gate would read as whole (#3708 R1)
run --skip mod-all "$c1"
[ "$rc" = 2 ] || fail "--skip mod-all without --mod: exit $rc, want 2: $out"
has "$out" "--mod" "the refusal says why"
run --mod --skip mod-all --skip wwd-linux --skip wwd-linux-vet "$c1"
[ "$rc" = 3 ] || fail "--mod with --skip mod-all: exit $rc, want 3: $out"
echo "$out" | grep "mod-all" | grep -q "跳過" || fail "mod-all must say 跳過: $out"
run --skip mod-hooks "$c1"
[ "$rc" = 2 ] || fail "--skip mod-hooks without --mod: exit $rc, want 2: $out"
has "$out" "--mod" "the refusal says why"
run --mod --skip mod-hooks "$c1"
[ "$rc" = 3 ] || fail "--mod with --skip mod-hooks: exit $rc, want 3: $out"
echo "$out" | grep "mod-hooks" | grep -q "跳過" || fail "mod-hooks must say 跳過: $out"
grep -q "mod-hooks" "$tmp/log" && fail "a skipped mod-hooks was sent: $(cat "$tmp/log")"

# 5. --no-cache goes to every pdx test; --mod adds the mod's two suites, mod-all (go test) and mod-hooks (its own *.test.ts), a row each
run --no-cache "$c1"
[ "$(grep -c -- "--no-cache" "$tmp/log")" = "$NALL" ] || fail "--no-cache on each of the $NALL tasks: $(cat "$tmp/log")"
run --mod "$c1"
[ "$rc" = 0 ] || fail "--mod all pass: exit $rc: $out"
for t in mod-all mod-hooks; do
	grep -q " test $t --json\$" "$tmp/log" || fail "--mod must send $t: $(cat "$tmp/log")"
	echo "$out" | grep "^$t " | grep -q "pass" || fail "--mod: $t must have a pass row: $out"
done
has "$out" "$((NALL + 2)) passed" "--mod counts both mod tasks"
export FAKE_RC_mod_hooks=1
run --mod "$c1"
unset FAKE_RC_mod_hooks
[ "$rc" = 1 ] || fail "a red mod-hooks fails the gate: exit $rc: $out"
echo "$out" | grep "^mod-hooks " | grep -q "FAIL" || fail "mod-hooks must be marked FAIL: $out"

# 6. a commit the remote does not have: nothing is sent, exit 2
run 0123456789012345678901234567890123456789
[ "$rc" = 2 ] || fail "unknown commit: exit $rc: $out"
[ ! -s "$tmp/log" ] || fail "nothing may be sent for an unknown commit: $(cat "$tmp/log")"
run
[ "$rc" = 2 ] || fail "no commit given: exit $rc"

# 7. a new cut: fetched, checked out, and leftovers of the earlier run are gone (a snapshot would carry them)
echo two > "$remote/a.txt"; g "$remote" add -A; g "$remote" commit -q -m two
c2=$(git -C "$remote" rev-parse HEAD)
echo junk > "$clone/leftover.txt"
mkdir -p "$clone/node_modules" && echo junk > "$clone/node_modules/x"
run "$c2"
[ "$rc" = 0 ] || fail "second cut: exit $rc: $out"
[ "$(git -C "$clone" rev-parse HEAD)" = "$c2" ] || fail "the clone did not move to the new cut"
[ ! -e "$clone/leftover.txt" ] && [ ! -e "$clone/node_modules" ] || fail "untracked leftovers must be removed before the snapshot"

# 8. a report is not a pass because pdx exited 0 (#3708 R2): the task, the state, the exit, the job id and the host must all be there
for bad in FAKE_EMPTY FAKE_BADSTATE FAKE_WRONGTASK FAKE_NOHOST; do
	export "$bad=wwd-linux"
	run "$c2"
	unset "$bad"
	[ "$rc" = 1 ] || fail "$bad: exit $rc, want 1: $out"
	echo "$out" | grep "wwd-linux " | grep -q "FAIL" || fail "$bad: wwd-linux must be FAIL: $out"
done

# 9. one gate run per clone, by a lock of the system (lockf, or flock): a second run is refused while one holds it, and the lock goes with the
# process that holds it, however it ends (no stale lock to take over)
hpid=""
if command -v lockf >/dev/null 2>&1; then lockf -k "$clone.lock" sleep 30 & hpid=$!
elif command -v flock >/dev/null 2>&1; then flock "$clone.lock" sleep 30 & hpid=$!
fi
if [ -n "$hpid" ]; then
	sleep 1
	run "$c2"
	[ "$rc" = 2 ] || fail "while the lock is held: exit $rc, want 2: $out"
	has "$out" "another release gate" "the refusal says why"
	[ ! -s "$tmp/log" ] || fail "nothing may be sent while the clone is in use"
	pkill -P "$hpid" 2>/dev/null || true # the holder's sleep: the lock goes with it, nothing else is cleaned up
	wait "$hpid" 2>/dev/null || true
	run "$c2"
	[ "$rc" = 0 ] || fail "after the holder is gone the lock is free: exit $rc: $out"
fi

# 9b. a TERM while the tasks are waiting ends them too (no pdx test is left waiting for a gate that is gone) and the gate exits 130
cat > "$tmp/pdx-slow" <<'EOF'
#!/bin/sh
echo $$ >> "$FAKE_PIDS"
exec sleep 60
EOF
chmod +x "$tmp/pdx-slow"
: > "$tmp/pids"
FAKE_PIDS="$tmp/pids" sh "$gate" --pdx "$tmp/pdx-slow" --clone "$clone" --remote "$remote" "$c2" > "$tmp/slow.out" 2>&1 &
gpid=$!
n=0; while [ "$(wc -l < "$tmp/pids")" -lt "$NALL" ] && [ $n -lt 100 ]; do sleep 0.2; n=$((n + 1)); done
[ "$(wc -l < "$tmp/pids")" -ge "$NALL" ] || fail "the $NALL tasks were not all started: $(cat "$tmp/slow.out")"
kill -TERM "$gpid"
set +e; wait "$gpid"; grc=$?; set -e
[ "$grc" = 130 ] || fail "a TERM: exit $grc, want 130: $(cat "$tmp/slow.out")"
sleep 1
for p in $(cat "$tmp/pids"); do
	kill -0 "$p" 2>/dev/null && fail "pdx test $p is still running after the gate was terminated"
done

# 9d. a pdx that ignores TERM is killed once the grace is over: nothing is left running when the gate has returned
cat > "$tmp/pdx-deaf" <<'EOF'
#!/bin/sh
trap '' TERM INT HUP
echo $$ >> "$FAKE_PIDS"
while :; do sleep 1; done
EOF
chmod +x "$tmp/pdx-deaf"
: > "$tmp/pids"
RELEASE_GATE_TERM_GRACE=2 FAKE_PIDS="$tmp/pids" sh "$gate" --pdx "$tmp/pdx-deaf" --clone "$clone" --remote "$remote" "$c2" > "$tmp/deaf.out" 2>&1 &
gpid=$!
n=0; while [ "$(wc -l < "$tmp/pids")" -lt "$NALL" ] && [ $n -lt 100 ]; do sleep 0.2; n=$((n + 1)); done
[ "$(wc -l < "$tmp/pids")" -ge "$NALL" ] || fail "the $NALL deaf tasks were not all started: $(cat "$tmp/deaf.out")"
kill -TERM "$gpid"
set +e; wait "$gpid"; grc=$?; set -e
[ "$grc" = 130 ] || fail "a TERM with pdx deaf: exit $grc, want 130: $(cat "$tmp/deaf.out")"
sleep 1
for p in $(cat "$tmp/pids"); do
	kill -0 "$p" 2>/dev/null && { kill -9 "$p" 2>/dev/null; fail "a pdx that ignores TERM was left running ($p)"; }
done

# 9e. a pdx that has ended leaves no pid file behind: the KILL after the grace goes to the pdx calls that are still there only (a number that
# was a pdx is another process by then)
cat > "$tmp/pdx-mixed" <<'EOF'
#!/bin/sh
echo $$ >> "$FAKE_PIDS"
[ "$2" = go-all ] && exit 0
trap '' TERM INT HUP
while :; do sleep 1; done
EOF
chmod +x "$tmp/pdx-mixed"
: > "$tmp/pids"
RELEASE_GATE_TERM_GRACE=2 FAKE_PIDS="$tmp/pids" sh "$gate" --pdx "$tmp/pdx-mixed" --clone "$clone" --remote "$remote" "$c2" > "$tmp/mixed.out" 2>&1 &
gpid=$!
n=0; while [ "$(wc -l < "$tmp/pids")" -lt "$NALL" ] && [ $n -lt 100 ]; do sleep 0.2; n=$((n + 1)); done
[ "$(wc -l < "$tmp/pids")" -ge "$NALL" ] || fail "the $NALL mixed tasks were not all started: $(cat "$tmp/mixed.out")"
sleep 1
logs=$(sed -n 's/.*logs \(.*\))$/\1/p' "$tmp/mixed.out" | head -n 1)
[ -d "$logs" ] || fail "no run directory in: $(cat "$tmp/mixed.out")"
[ ! -e "$logs/go-all.pid" ] || fail "the pid file of a pdx that has ended must be gone"
[ -e "$logs/spa-full.pid" ] || fail "the pid file of a pdx that is still running must be there"
kill -TERM "$gpid"
set +e; wait "$gpid"; set -e
sleep 1
for p in $(cat "$tmp/pids"); do
	kill -0 "$p" 2>/dev/null && { kill -9 "$p" 2>/dev/null; fail "a pdx was left running ($p)"; }
done

# 9c. a TERM at any moment of the start (before the tasks are sent, while they are being started, once they all are) leaves no pdx behind
for delay in 0 0.05 0.1 0.15 0.2 0.3 0.4 0.6; do
	: > "$tmp/pids"
	FAKE_PIDS="$tmp/pids" sh "$gate" --pdx "$tmp/pdx-slow" --clone "$clone" --remote "$remote" "$c2" > "$tmp/slow.out" 2>&1 &
	gpid=$!
	# not before the fork has exec'd the gate: until then it has this script's handlers (the EXIT trap), and a TERM they take is lost (#4584)
	n=0; until ps -ww -o command= -p "$gpid" | grep -qF -- "sh $gate "; do
		sleep 0.01; n=$((n + 1)); [ $n -lt 500 ] || fail "the gate did not start: $(cat "$tmp/slow.out")"
	done
	sleep "$delay"
	kill -TERM "$gpid" 2>/dev/null || true
	set +e; wait "$gpid"; grc=$?; set -e
	case $grc in 130 | 143) ;; *) fail "a TERM after ${delay}s: exit $grc: $(cat "$tmp/slow.out")" ;; esac
	sleep 1
	for p in $(cat "$tmp/pids"); do
		kill -0 "$p" 2>/dev/null && fail "a TERM after ${delay}s left pdx test $p running"
	done
done

# 10. the commit must be a hash that the remote has on a branch: a ref name, or a commit that only the clone has, is refused
run main
[ "$rc" = 2 ] || fail "a ref name: exit $rc, want 2: $out"
g "$clone" commit -q --allow-empty -m "only here"
local_only=$(git -C "$clone" rev-parse HEAD)
run "$local_only"
[ "$rc" = 2 ] || fail "a commit not on the remote: exit $rc, want 2: $out"
has "$out" "not on any branch" "the refusal says why"
[ ! -s "$tmp/log" ] || fail "nothing may be sent for a commit the remote does not have"

# 11. the clone must still be at the commit when the tasks are done (a snapshot is taken as each is sent)
FAKE_MOVE_TO=$c1 run "$c2"
[ "$rc" = 1 ] || fail "a clone that moved: exit $rc, want 1: $out"
has "$out" "moved" "the table says the clone moved"
unset FAKE_MOVE_TO

# 12. every run has a directory of its own
runs="$(dirname "$clone")/runs"
before=$(ls "$runs" | wc -l)
run "$c2"; run "$c2"
after=$(ls "$runs" | wc -l)
[ $((after - before)) = 2 ] || fail "two runs must leave two run directories: $before → $after"

echo ok
