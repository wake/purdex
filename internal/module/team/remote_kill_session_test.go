// internal/module/team/remote_kill_session_test.go
package teammod

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// The tmux session of a SPAWNED remote member ends with its kill (#4706). Everything runs on tmux.FakeExecutor and a fake
// signal. The member is op cmdUUID1, session sid-m1, pid 31, in tmux session $0 (the only one).

// spawnedRemote is a member a lead host spawned here; its process ends when it is signalled, unless the test says otherwise.
func spawnedRemote(t *testing.T) (*fixture, *int) {
	t.Helper()
	f, root := remoteSpawnFixture(t)
	f.register("%0", "sid-m1")
	if code, body := f.postCmd(leadPrincipal(), spawnCommand(cmdUUID1, root)); code != http.StatusOK {
		t.Fatalf("spawn = %d %s", code, body)
	}
	f.m.spawnWG.Wait()
	if r, ok, err := f.m.store.RemoteMember(cmdUUID1); err != nil || !ok || r.PID != 31 {
		t.Fatalf("remote member = %+v %v %v", r, ok, err)
	}
	if !f.memberSessionAlive() {
		t.Fatal("the spawn made no tmux session")
	}
	signals := 0
	f.m.killProcess = func(pid int) error {
		if pid != 31 {
			t.Errorf("signalled %d", pid)
		}
		signals++
		f.endMember()
		return nil
	}
	return f, &signals
}

func (f *fixture) memberSessionAlive() bool {
	name, _ := team.SpawnTmuxName(cmdUUID1)
	return f.tmux.HasSession(name)
}

// endMember ends the member's process: the process table and the registry no longer show it.
func (f *fixture) endMember() {
	f.origins.mu.Lock()
	f.origins.otherProc = map[int]bool{31: true}
	f.origins.mu.Unlock()
	f.unlistMember()
}

// unlistMember takes sid-m1 out of the registry.
func (f *fixture) unlistMember() {
	f.origins.mu.Lock()
	f.origins.dead = map[string]bool{"sid-m1": true}
	f.origins.mu.Unlock()
	f.so.mu.Lock()
	delete(f.so.members, "sid-m1")
	f.so.mu.Unlock()
}

func (f *fixture) killSpawned(want string) {
	f.t.Helper()
	code, body := f.postCmd(leadPrincipal(), killCmd(cmdUUID2, cmdUUID1))
	if code != http.StatusOK || outcomeState(f.t, body) != want {
		f.t.Fatalf("kill = %d %s, want %s", code, body, want)
	}
}

func (f *fixture) killSpawnedRetry() {
	f.t.Helper()
	if code, body := f.postCmd(leadPrincipal(), killCmd(cmdUUID2, cmdUUID1)); code != http.StatusServiceUnavailable {
		f.t.Fatalf("kill = %d %s, want a retryable 503", code, body)
	}
}

func (f *fixture) wantNoTmuxKill() {
	f.t.Helper()
	if calls := f.tmux.KillIfInstanceCalls(); len(calls) != 0 || !f.memberSessionAlive() {
		f.t.Fatalf("tmux kills %+v, session alive %v; want it untouched", calls, f.memberSessionAlive())
	}
}

func TestRemoteKillSession_EndsWithTheProcess(t *testing.T) {
	f, signals := spawnedRemote(t)
	f.killSpawned("killed")
	if *signals != 1 || f.memberSessionAlive() {
		t.Fatalf("signals %d, session alive %v", *signals, f.memberSessionAlive())
	}
	f.killSpawned("killed") // a replay: nothing is left, and that is no error
	if *signals != 1 || len(f.tmux.KillIfInstanceCalls()) != 1 {
		t.Fatalf("the replay acted: signals %d, tmux kills %+v", *signals, f.tmux.KillIfInstanceCalls())
	}
}

// The process takes a moment to end: the session is killed after it, never before.
func TestRemoteKillSession_WaitsForTheProcessToEnd(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.killProcess = func(int) error { return nil }
	polls := 0
	f.m.spawnSleep = func(context.Context, time.Duration) {
		f.wantNoTmuxKill()
		if polls++; polls == 3 {
			f.endMember()
		}
	}
	f.killSpawned("killed")
	if polls != 3 || f.memberSessionAlive() {
		t.Fatalf("polls %d, session alive %v", polls, f.memberSessionAlive())
	}
}

// A process that outlives the wait keeps its session; the lead host's retry of the same command finishes the job.
func TestRemoteKillSession_AProcessStillRunningKeepsItUntilTheRetry(t *testing.T) {
	f, _ := spawnedRemote(t)
	end := f.m.killProcess
	f.m.killProcess = func(int) error { return nil }
	f.killSpawnedRetry()
	f.wantNoTmuxKill()
	f.m.killProcess = end
	f.killSpawned("killed")
	if f.memberSessionAlive() {
		t.Fatal("the retry left the session")
	}
}

// A retryable answer holds the lead host's queue for this host, so it is given for a bounded time only; past it nothing is
// closed any more, however late the same command comes again: the shell may be in use by then.
func TestRemoteKillSession_AProcessThatNeverEndsStopsBeingRetried(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.killProcess = func(int) error { return nil }
	f.killSpawnedRetry()
	f.clock.Add(killSessionGiveUp.Milliseconds())
	f.killSpawned("killed")
	f.wantNoTmuxKill()
	f.endMember()
	f.killSpawned("killed")
	f.wantNoTmuxKill()
}

func TestRemoteKillSession_AProcessThatCannotBeCheckedKeepsIt(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.killProcess = func(int) error {
		f.origins.mu.Lock()
		f.origins.procErr = errors.New("start time cannot be read")
		f.origins.mu.Unlock()
		return nil
	}
	f.killSpawnedRetry()
	f.wantNoTmuxKill()
}

func TestRemoteKillSession_TmuxDoesNotAnswer_KeepsItUntilTheRetry(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.tmux.SetPaneIdentityErr(errors.New("tmux: timed out"))
	f.killSpawnedRetry()
	f.wantNoTmuxKill()
	f.tmux.SetPaneIdentityErr(nil)
	f.killSpawned("killed")
	if f.memberSessionAlive() {
		t.Fatal("the retry left the session")
	}
}

func TestRemoteKillSession_AnotherGenerationIsNotKilled(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.tmux.SetInstance("9999:1800000000")
	f.killSpawned("killed")
	f.wantNoTmuxKill()
}

// The tag is cleared or another's: the session was taken over. That is the end of it, not a refusal of the kill.
func TestRemoteKillSession_WithoutTheSpawnTagItIsNotKilled(t *testing.T) {
	for _, tag := range []string{"", cmdUUID3} {
		f, _ := spawnedRemote(t)
		name, _ := team.SpawnTmuxName(cmdUUID1)
		f.tmux.SetSessionTag(name, spawnTagOption, tag)
		f.killSpawned("killed")
		f.wantNoTmuxKill()
	}
}

func TestRemoteKillSession_AnAdoptedMembersSessionIsNeverTouched(t *testing.T) {
	f, signals := spawnedRemote(t)
	if _, err := f.m.store.db.Exec(`UPDATE remote_members SET origin = ? WHERE mk = ?`, team.MemberOriginAdopted, cmdUUID1); err != nil {
		t.Fatal(err)
	}
	f.killSpawned("killed")
	f.wantNoTmuxKill()
	if *signals != 1 {
		t.Fatalf("signals %d", *signals)
	}
}

// The process had ended before the kill came: the answer is gone, nothing is signalled, and the shell left behind is closed
// as the local kill of a gone member does.
func TestRemoteKillSession_OfAMemberAlreadyGoneIsClosed(t *testing.T) {
	f, signals := spawnedRemote(t)
	f.endMember()
	f.killSpawned("gone")
	if *signals != 0 || f.memberSessionAlive() {
		t.Fatalf("signals %d, session alive %v", *signals, f.memberSessionAlive())
	}
}

// gone, yet something of the member runs: its process under another session id (a /clear), or its conversation in another
// process (a resume). Neither is ended by closing the terminal under it.
func TestRemoteKillSession_GoneButStillRunningIsNotKilled(t *testing.T) {
	t.Run("the process lives under another session id", func(t *testing.T) {
		f, _ := spawnedRemote(t)
		f.unlistMember()
		f.killSpawned("gone")
		f.wantNoTmuxKill()
	})
	t.Run("the conversation lives in another process", func(t *testing.T) {
		f, _ := spawnedRemote(t)
		f.endMember()
		f.origins.mu.Lock()
		f.origins.dead = nil
		f.origins.mu.Unlock()
		f.so.mu.Lock()
		f.so.members["sid-m1"] = team.Origin{SessionID: "sid-m1", PID: 77, ProcStart: "p77"}
		f.so.mu.Unlock()
		f.killSpawned("gone")
		f.wantNoTmuxKill()
	})
}

// A row that recorded no process cannot be shown to have ended (the real SameProcess errors on it, for ever): left, not retried.
func TestRemoteKillSession_ARowWithoutAProcessIsNotKilled(t *testing.T) {
	f, _ := spawnedRemote(t)
	if _, err := f.m.store.db.Exec(`UPDATE remote_members SET pid = 0, proc_start = '' WHERE mk = ?`, cmdUUID1); err != nil {
		t.Fatal(err)
	}
	f.origins.mu.Lock()
	f.origins.procErr = errors.New("process 0: start time cannot be verified")
	f.origins.mu.Unlock()
	f.killSpawned("gone")
	f.wantNoTmuxKill()
}

// The consent is withdrawn while the process is ending: the session is left.
func TestRemoteKillSession_ConsentWithdrawnDuringTheWait(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.killProcess = func(int) error { return nil }
	f.m.spawnSleep = func(context.Context, time.Duration) {
		grantLeadHost(f, false)
		f.endMember()
	}
	f.killSpawned("killed")
	f.wantNoTmuxKill()
}

// afterRead runs once, between the read of the session's identity and the kill that follows it.
type afterRead struct {
	*tmux.FakeExecutor
	then func()
}

func (a *afterRead) PaneIdentity(ctx context.Context, target, option string) (tmux.PaneIdentity, error) {
	id, err := a.FakeExecutor.PaneIdentity(ctx, target, option)
	if then := a.then; then != nil {
		a.then = nil
		then()
	}
	return id, err
}

// The tag is cleared after it was read: the tmux server compares it where it kills. The retry sees the session taken over.
func TestRemoteKillSession_TheTagClearedAfterTheReadIsNotKilled(t *testing.T) {
	f, _ := spawnedRemote(t)
	name, _ := team.SpawnTmuxName(cmdUUID1)
	f.m.tmux = &afterRead{f.tmux, func() { f.tmux.SetSessionTag(name, spawnTagOption, "") }}
	f.killSpawnedRetry()
	if !f.memberSessionAlive() {
		t.Fatal("a session taken over was killed")
	}
	f.killSpawned("killed")
	if !f.memberSessionAlive() {
		t.Fatal("the retry killed a session taken over")
	}
}

func TestKillMember_TheTagClearedAfterTheReadIsNotKilled(t *testing.T) {
	f, root := newTeamFixture(t, 1)
	m1 := f.member(1, root, "sid-m1", "w-one", nil)
	op, _, err := f.m.store.GetSpawnOp(m1.SpawnOp)
	if err != nil {
		t.Fatal(err)
	}
	f.m.tmux = &afterRead{f.tmux, func() { f.tmux.SetSessionTag(op.TmuxName, spawnTagOption, "") }}
	if code, _, e := f.kill("/tmp/10.sock", m1.Ref); code != http.StatusServiceUnavailable {
		t.Fatalf("kill = %d %+v, want a retryable 503", code, e)
	}
	if !f.tmux.HasSession(op.TmuxName) {
		t.Fatal("a session taken over was killed")
	}
	if code, _, e := f.kill("/tmp/10.sock", m1.Ref); code != http.StatusConflict || e.Error != team.ErrNotYourMember || !f.tmux.HasSession(op.TmuxName) {
		t.Fatalf("the next kill = %d %+v, want 409 for the missing tag", code, e)
	}
}

func TestRemoteKillSession_ConsentWithdrawnDuringTheTmuxRead(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.tmux = &afterRead{f.tmux, func() { grantLeadHost(f, false) }}
	f.killSpawned("killed")
	f.wantNoTmuxKill()
}

func TestRemoteKillSession_AHungTmuxIsRetryable(t *testing.T) {
	f, _ := spawnedRemote(t)
	hung := hangKills(f)
	f.killSpawnedRetry()
	if n := len(hung.started); n != 1 {
		t.Fatalf("kills = %d, want 1", n)
	}
}

// The registry has a file it cannot verify: the conversation may be running in another process.
func TestRemoteKillSession_AnUnknownPresenceKeepsItUntilTheRetry(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.spawnSleep = func(context.Context, time.Duration) {
		f.endMember()
		f.origins.mu.Lock()
		f.origins.dead, f.origins.unknown = nil, map[string]bool{"sid-m1": true}
		f.origins.mu.Unlock()
	}
	f.m.killProcess = func(int) error { return nil }
	f.killSpawnedRetry()
	f.wantNoTmuxKill()
	f.endMember()
	f.origins.mu.Lock()
	f.origins.unknown = nil
	f.origins.mu.Unlock()
	f.killSpawned("killed")
	if f.memberSessionAlive() {
		t.Fatal("the retry left the session")
	}
}

// The same conversation is resumed (in that very shell, say) while tmux is being read.
func TestRemoteKillSession_AResumeDuringTheTmuxReadKeepsIt(t *testing.T) {
	f, _ := spawnedRemote(t)
	f.m.tmux = &afterRead{f.tmux, func() {
		f.origins.mu.Lock()
		f.origins.dead = nil // live again
		f.origins.mu.Unlock()
	}}
	f.killSpawned("killed")
	f.wantNoTmuxKill()
}
