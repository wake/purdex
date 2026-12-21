package agent

import (
	"encoding/json"
	"testing"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
	"github.com/wake/purdex/internal/quota"
	"github.com/wake/purdex/internal/tmux"
)

type sinkSpy struct{ got []string }

func (s *sinkSpy) ObserveStatusline(raw json.RawMessage) { s.got = append(s.got, string(raw)) }

func sinkModule(t *testing.T) (*Module, *sinkSpy) {
	m := newTestModule(t)
	m.sessions = &fakeSessionProvider{sessions: []session.SessionInfo{{Name: "sess1", Code: "code-1"}}}
	m.core = core.New(core.CoreDeps{})
	m.core.Tmux = tmux.NewFakeExecutor()
	spy := &sinkSpy{}
	m.core.Registry.Register(quota.StatuslineKey, spy)
	return m, spy
}

func TestStatuslineSink_ReceivesTheRawStatus(t *testing.T) {
	m, spy := sinkModule(t)
	postStatus(t, m, "sess1", `{"session_id":"A","x":1}`)
	if len(spy.got) != 1 || spy.got[0] != `{"session_id":"A","x":1}` {
		t.Fatalf("sink got %q", spy.got)
	}
}

func TestStatuslineSink_SelfTestTrafficNeverReachesIt(t *testing.T) {
	m, spy := sinkModule(t)
	nonce := testNoncePrefix + "n1"
	m.registerTestObserver(nonce)
	postStatus(t, m, nonce, `{"session_id":"A"}`)
	if len(spy.got) != 0 {
		t.Fatalf("sink got %q for a self-test post", spy.got)
	}
}

func TestStatuslineSink_NoSinkRegisteredIsFine(t *testing.T) {
	m := usageModule(t) // a Core without a Registry at all
	postStatus(t, m, "sess1", `{"session_id":"A"}`)
	m.core.Registry = core.NewServiceRegistry() // and one with an empty Registry
	postStatus(t, m, "sess1", `{"session_id":"A"}`)
}
