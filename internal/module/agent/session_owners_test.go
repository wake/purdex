package agent

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/wake/purdex/internal/tmux"
)

// sameAsResolve checks the list against ResolveSessionOwner (its first is that answer) and returns the session ids in order.
func sameAsResolve(t *testing.T, m *Module, code string) []string {
	t.Helper()
	owners, err := m.SessionOwners(context.Background(), code)
	if err != nil {
		t.Fatalf("SessionOwners: %v", err)
	}
	one, found, err := m.ResolveSessionOwner(context.Background(), code)
	if err != nil || found != (len(owners) > 0) || (found && owners[0] != one) {
		t.Fatalf("ResolveSessionOwner = %+v %v %v, list = %+v", one, found, err, owners)
	}
	var ids []string
	for _, o := range owners {
		ids = append(ids, o.SessionID)
	}
	return ids
}

func TestSessionOwners_TwoPanesNewestFirst(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	attachPane(fake, "%1", "$0", "200")
	attachPane(fake, "%2", "$0", "210")
	seedIdentityFrame(t, m, "%1", "cc", 100, "t100", 10, "sess-a", "/a")
	seedIdentityFrame(t, m, "%2", "codex", 110, "t110", 20, "sess-b", "/b")
	withProcessTree(t, map[int]int{100: 200, 200: 1, 110: 210, 210: 1})
	withLivePids(t, map[int]string{100: "t100", 110: "t110"})
	if ids := sameAsResolve(t, m, codeOf(t, "$0")); !slices.Equal(ids, []string{"sess-b", "sess-a"}) {
		t.Fatalf("owners = %v", ids)
	}
}

func TestSessionOwners_TwoRootsInOnePane(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	attachPane(fake, "%1", "$0", "200")
	seedIdentityFrame(t, m, "%1", "cc", 100, "t100", 10, "sess-a", "/a") // suspended, say
	seedIdentityFrame(t, m, "%1", "cc", 101, "t101", 20, "sess-b", "/b")
	withProcessTree(t, map[int]int{100: 200, 101: 200, 200: 1})
	withLivePids(t, map[int]string{100: "t100", 101: "t101"})
	if ids := sameAsResolve(t, m, codeOf(t, "$0")); !slices.Equal(ids, []string{"sess-b", "sess-a"}) {
		t.Fatalf("owners = %v", ids)
	}
}

func TestSessionOwners_APaneMovedDuringTheWalkIsLeftOut(t *testing.T) {
	m, fake, _ := newProvenanceQueryModule(t)
	attachPane(fake, "%1", "$0", "200")
	attachPane(fake, "%2", "$0", "210")
	seedIdentityFrame(t, m, "%1", "cc", 100, "t100", 10, "sess-a", "/a")
	seedIdentityFrame(t, m, "%2", "cc", 110, "t110", 20, "sess-b", "/b")
	withProcessTree(t, map[int]int{100: 200, 200: 1, 110: 210, 210: 1})
	withLivePids(t, map[int]string{100: "t100", 110: "t110"})
	withProcessReadHook(t, func() { fake.SetPaneSessionID("%2", "$1") })
	owners, err := m.SessionOwners(context.Background(), codeOf(t, "$0"))
	if err != nil || len(owners) != 1 || owners[0].SessionID != "sess-a" {
		t.Fatalf("owners = %+v, %v", owners, err)
	}
}

func TestSessionOwners_AWalkThatCannotFinishIsAnErrorNotAPartialList(t *testing.T) {
	for name, brk := range map[string]func(fake *tmux.FakeExecutor, cancel context.CancelFunc){
		"the second listing fails": func(fake *tmux.FakeExecutor, _ context.CancelFunc) {
			fake.SetListAllPanesError(errors.New("server exited"))
		},
		"the request runs out": func(_ *tmux.FakeExecutor, cancel context.CancelFunc) { cancel() },
	} {
		t.Run(name, func(t *testing.T) {
			m, fake, _ := newProvenanceQueryModule(t)
			codeA, _ := seedCandidateAndNoCandidate(t, m, fake)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			withProcessReadHook(t, func() { brk(fake, cancel) })
			if owners, err := m.SessionOwners(ctx, codeA); err == nil || len(owners) != 0 {
				t.Fatalf("owners = %+v, err = %v", owners, err)
			}
		})
	}
}
