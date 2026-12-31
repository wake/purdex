package agent

import (
	"strings"
	"testing"

	agentpkg "github.com/wake/purdex/internal/agent"
)

// #4448: the parent ends between the hook's frame read and its write.
func TestHook_ParentDeletedMidWrite(t *testing.T) {
	m := runningRootModule(t)
	parent := seedFrame(t, m, "%9", "cc", 900, "t900", 10)
	child := loadFrame(t, m, "%5", 100, "t100")
	child.ParentFrameID = parent.FrameID
	if _, err := m.frames.Upsert(child); err != nil {
		t.Fatalf("link the child: %v", err)
	}
	g, stack := gateProcessRead(t)
	stop := startHook(func() { rootHook(t, m, "PdxStop", "S1", "") })
	await(t, g.entered, "the Stop to be held")
	// Held in senderProcessInfo, which applyFrameEvent calls after GetByIdentity read the parent id.
	if !strings.Contains(*stack, "senderProcessInfo") {
		t.Fatalf("held somewhere else:\n%s", *stack)
	}
	if err := m.frames.Delete(parent.FrameID); err != nil {
		t.Fatalf("delete parent: %v", err)
	}
	close(g.release)
	await(t, stop, "the Stop")

	got := loadFrame(t, m, "%5", 100, "t100")
	if got.Status != agentpkg.StatusIdle || got.ParentFrameID != "" {
		t.Fatalf("status = %q parent = %q, want idle and no parent", got.Status, got.ParentFrameID)
	}
}
