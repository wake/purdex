package main

import (
	"testing"

	"github.com/wake/purdex/internal/team"
)

// A spawn that failed never exits 0, whatever its reason, one this CLI does not know included (#4515); the reason is the last word.
func TestSpawnCmd_EveryFailureExitsNonZero(t *testing.T) {
	for reason, want := range map[string]int{
		team.SpawnReasonStartTimeout: ExitMemberFailed,
		"remote_unreachable":         ExitMemberFailed,
		team.ErrCwdOutsideGrant:      ExitRefused,
		"host_not_allowed":           ExitRefused,
		"capacity_exceeded":          ExitRefused,
		team.SpawnReasonCreateFailed: ExitError,
		team.SpawnReasonLaunchFailed: ExitError,
		team.SpawnReasonNameTaken:    ExitError,
		team.SpawnReasonAbandoned:    ExitError,
		team.SpawnReasonDenied:       ExitDenied,
		team.SpawnReasonTimeout:      ExitTimeout,
		team.SpawnReasonCLIGone:      ExitCancelled,
		team.ErrUnattendedRefused:    ExitRefused,
		"a_newer_daemons_reason":     ExitError,
	} {
		d := &fakeTeamCmdDaemon{spawns: []func(team.SpawnRequest) answer{func(req team.SpawnRequest) answer {
			return spawnOp(req, team.SpawnFailed, reason)
		}}}
		code, stdout, stderr := driveTeamCmd(t, runSpawnCmd, d, "--model", "sonnet", "--brief", "hi")
		if code != want || stdout != "" || lastToken(stderr) != reason || len(d.sendReq) != 0 {
			t.Errorf("%s: code=%d want %d, stdout=%q stderr=%q sends=%d", reason, code, want, stdout, stderr, len(d.sendReq))
		}
	}
}
