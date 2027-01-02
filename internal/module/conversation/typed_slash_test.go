package conversation

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/promptq"
	"github.com/wake/purdex/internal/slashcmds"
)

// Slash commands through the typed routes (deck slash commands spec §3).

// The list also offers the person-only names: they must be refused whatever the list says.
var slashList = slashcmds.Answer{Commands: []slashcmds.Command{
	{Name: "clear", Builtin: true}, {Name: "context", Builtin: true}, {Name: "compact", Builtin: true},
	{Name: "cost", Builtin: true}, {Name: "mcp", Builtin: true}, {Name: "model", Builtin: true}, {Name: "effort", Builtin: true},
	{Name: "mine", Aliases: []string{"m"}}, {Name: "team"}, {Name: "lead"}, {Name: "relay"}, {Name: "TEAM"},
	{Name: "purdex:lead"}, {Name: "te\u200dam"},
}}

type slashTyped struct {
	*tenv
	owner agent.PaneOwner
	asked int
	qErr  error
	onAsk func()
}

func newSlashTyped(t *testing.T) *slashTyped {
	t.Helper()
	s := &slashTyped{tenv: newTEnv(t), owner: tOwner}
	s.owner.Cwd, s.owner.ProcessStartTime = "/term", "start-1"
	s.mod.core.Cfg.Nex.ClaudeBin = "/fake/claude"
	s.mod.td.owners = tResolver{found: true, owner: s.owner}
	s.panes.panes = []agent.PaneOwner{s.owner}
	s.mod.slash.Query = func(context.Context, slashcmds.Options) (slashcmds.Answer, error) {
		s.asked++
		if s.onAsk != nil {
			s.onAsk()
		}
		return slashList, s.qErr
	}
	return s
}

func (s *slashTyped) untouched(t *testing.T) {
	t.Helper()
	assert.Zero(t, s.fm.count(promptq.KindFill), "a fill went out")
	assert.Zero(t, s.keys.n(), "a key went out")
}

func TestTypedSlash_AllowedCommandsAreHanded(t *testing.T) {
	for text, sent := range map[string]string{
		"/clear": "/clear", "/context": "/context", "/compact": "/compact", "/mine": "/mine",
		"/mine do this": "/mine do this", "  /context": "/context", "\u200d\n/context": "/context",
	} {
		t.Run(text, func(t *testing.T) {
			s := newSlashTyped(t)
			answer(t, s.submit("a1", text), 200, "handed", "fill", "")
			require.Equal(t, 1, s.fm.count(promptq.KindFill))
			assert.Equal(t, sent, s.fm.jobs[0].Text)
			assert.Equal(t, 1, s.keys.n())
		})
	}
}

func TestTypedSlash_OtherCommandsNeedTheTerminal(t *testing.T) {
	s := newSlashTyped(t)
	for _, text := range []string{"/cost", "/mcp", "/model", "/effort", "/nope", "/", "/m", "/Compact", "!ls", "  /cost"} {
		errOf(t, s.submit("b1", text), 400, "needs_terminal")
	}
	s.untouched(t)
	assert.Empty(t, stagesOf(s.mod))
}

func TestTypedSlash_PersonOnlyCommandsAreRefusedWithoutAskingForTheList(t *testing.T) {
	s := newSlashTyped(t)
	for _, text := range []string{"/team", "/relay now", "/purdex:lead", "/TEAM", " /team", "/te\u200dam"} {
		errOf(t, s.submit("p1", text), 400, "needs_terminal")
	}
	assert.Zero(t, s.asked)
	s.untouched(t)
	assert.Empty(t, stagesOf(s.mod))
}

func TestTypedSlash_NoListRefuses(t *testing.T) {
	for name, setup := range map[string]func(*slashTyped){
		"the query fails": func(s *slashTyped) { s.qErr = errors.New("boom") },
		"no working directory": func(s *slashTyped) {
			o := s.owner
			o.Cwd = ""
			s.mod.td.owners = tResolver{found: true, owner: o}
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSlashTyped(t)
			setup(s)
			errOf(t, s.submit("n1", "/context"), 400, "needs_terminal")
			s.untouched(t)
			assert.Empty(t, stagesOf(s.mod))
		})
	}
}

// The App gave up while the list was asked for (or had it from the cache): nothing is typed after that.
func TestTypedSlash_ACancelledRequestTypesNothing(t *testing.T) {
	for _, cached := range []bool{false, true} {
		s := newSlashTyped(t)
		ctx, cancel := context.WithCancel(context.Background())
		if cached {
			answer(t, s.submit("warm", "/context"), 200, "handed", "fill", "")
			cancel()
		} else {
			s.onAsk = cancel
		}
		fills, keys := s.fm.count(promptq.KindFill), s.keys.n()
		for _, route := range []string{"submit", "submit-reset"} {
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", "/api/sessions/"+tCode+"/"+route, strings.NewReader(resetBody("c-"+route, resetReq{"text": "/context"})))
			s.mux.ServeHTTP(w, r.WithContext(ctx))
			errOf(t, w, 400, "needs_terminal")
			assert.NotContains(t, stagesOf(s.mod), "c-"+route)
		}
		assert.Equal(t, fills, s.fm.count(promptq.KindFill), "cached %v", cached)
		assert.Equal(t, keys, s.keys.n(), "cached %v", cached)
	}
}

func TestTypedSlash_AReplayDoesNotAskAgain(t *testing.T) {
	s := newSlashTyped(t)
	var later time.Duration
	s.mod.slash.Now = func() time.Time { return time.Now().Add(later) }
	answer(t, s.submit("r1", "/context"), 200, "handed", "fill", "")
	later = time.Hour // the cache has expired: a second look would ask
	s.qErr = errors.New("boom")
	answer(t, s.submit("r1", "/context"), 200, "handed", "fill", "")
	assert.Equal(t, 1, s.asked)
	assert.Equal(t, 1, s.keys.n())
}

// Another request of the id sent the command while this one was still asking: "not sent" would make the App send it twice.
func TestTypedSlash_ARefusalLooksForTheIdAgain(t *testing.T) {
	s := newSlashTyped(t)
	elsewhere := s.owner
	elsewhere.Cwd = "/elsewhere"
	s.mod.td.owners, s.panes.panes = tResolver{found: true, owner: elsewhere}, []agent.PaneOwner{elsewhere}
	answer(t, s.submit("warm", "/context"), 200, "handed", "fill", "")
	var other *httptest.ResponseRecorder
	s.onAsk = func() {
		s.mod.td.owners = tResolver{found: true, owner: elsewhere} // its list is known
		other = s.submit("d1", "/context")
		s.qErr = errors.New("boom")
	}
	s.mod.td.owners = tResolver{found: true, owner: s.owner}
	w := s.submit("d1", "/context")
	require.NotNil(t, other)
	answer(t, other, 200, "handed", "fill", "")
	answer(t, w, 200, "handed", "fill", "")
	assert.Equal(t, 2, s.keys.n(), "the warm-up and d1 once")
}

func TestTypedSlash_TheOwnerMustBeTheSameRunInTheSameDirectory(t *testing.T) {
	for name, change := range map[string]func(*agent.PaneOwner){
		"frame":      func(o *agent.PaneOwner) { o.FrameID = "f2" },
		"pid":        func(o *agent.PaneOwner) { o.PID = 101 },
		"start time": func(o *agent.PaneOwner) { o.ProcessStartTime = "start-2" },
		"cwd":        func(o *agent.PaneOwner) { o.Cwd = "/elsewhere" },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSlashTyped(t)
			then := s.owner
			change(&then)
			s.mod.td.owners = &tFlip{first: s.owner, then: then}
			answer(t, s.submit("o1", "/context"), 409, "refused", "", "owner_changed")
			s.untouched(t)

			s.mod.td.owners = tResolver{found: true, owner: s.owner} // only the pane check sees it
			s.panes.panes = []agent.PaneOwner{then}
			answer(t, s.submit("o2", "/context"), 409, "refused", "", "owner_changed")
			s.untouched(t)

			s.mod.td.owners = &tFlip{first: s.owner, then: then}
			answer(t, s.submit("o3", "hello"), 200, "handed", "fill", "")
		})
	}
}

func TestTypedSlash_OnlyAnIdleSessionTakesACommand(t *testing.T) {
	for _, light := range []string{"running", "error", "clear", "unknown", "", "waiting"} {
		for _, route := range []string{"submit", "submit-reset"} {
			t.Run(route+" "+light, func(t *testing.T) {
				s := newSlashTyped(t)
				s.light.seq = []string{light}
				want := "command_needs_idle"
				if light == "waiting" {
					want = "waiting"
				}
				answer(t, s.on(route, "i1", resetReq{"text": "/context"}), 409, "refused", "", want)
				s.untouched(t)
			})
		}
	}
	s := newSlashTyped(t)
	s.light.seq = []string{"running"}
	answer(t, s.submit("i2", "hello"), 200, "handed", "fill", "")
}

// The owner lookup's status may be old: it proves nothing, and a reset would already have replaced the draft.
func TestTypedSlash_ALightThatCannotBeReadIsNotIdle(t *testing.T) {
	for _, route := range []string{"submit", "submit-reset"} {
		t.Run(route, func(t *testing.T) {
			s := newSlashTyped(t)
			o := s.owner
			o.Status = "idle"
			s.mod.td.owners = tResolver{found: true, owner: o}
			s.light.seq = []string{"!"}
			answer(t, s.on(route, "l1", resetReq{"text": "/context"}), 409, "refused", "", "command_needs_idle")
			s.untouched(t)
		})
	}
}

func TestTypedSlash_TheLightIsReadAgainBeforeTheEnter(t *testing.T) {
	for after, want := range map[string]string{"running": "command_needs_idle", "waiting": "waiting", "!": "light_unavailable"} {
		t.Run(after, func(t *testing.T) {
			s := newSlashTyped(t)
			s.light.seq = []string{"idle", "idle", after}
			answer(t, s.submit("e1", "/context"), 409, "refused", "", want)
			assert.Zero(t, s.keys.n(), "no Enter")
			assert.Equal(t, 1, s.fm.count(promptq.KindFill))
			assert.Equal(t, 1, s.fm.count(promptq.KindClearIf), "the composer is cleared")
		})
	}
}

// A turn that starts while the pane is checked: nothing is filled, so a reset leaves the draft it would have replaced.
func TestTypedSlash_IdleIsCheckedLastBeforeTheFill(t *testing.T) {
	for _, route := range []string{"submit", "submit-reset"} {
		t.Run(route, func(t *testing.T) {
			s := newSlashTyped(t)
			s.keys.onCheck = func() {
				s.light.mu.Lock()
				s.light.seq = []string{"running"}
				s.light.mu.Unlock()
			}
			answer(t, s.on(route, "l2", resetReq{"text": "/context"}), 409, "refused", "", "command_needs_idle")
			s.untouched(t)
		})
	}
}

// Keys mode types blind: a command never goes that way, not even when the mod leaves after the last check.
func TestTypedSlash_WithoutTheModNothingIsTyped(t *testing.T) {
	for _, when := range []string{"before", "during the pane check"} {
		t.Run(when, func(t *testing.T) {
			s := newSlashTyped(t)
			s.mod.tune.keysAfter = time.Nanosecond
			if when == "before" {
				s.owners.drop()
			} else {
				s.keys.onCheck = s.owners.drop
			}
			answer(t, s.submit("m1", "/context"), 409, "refused", "", "no_owner_yet")
			s.untouched(t)
		})
	}
}

func TestTypedSlash_Reset(t *testing.T) {
	s := newSlashTyped(t)
	answer(t, s.reset("s1", resetReq{"text": "/context"}), 200, "handed", "fill", "")
	assert.Equal(t, "/context", s.fm.jobs[0].Text)
	errOf(t, s.reset("s2", resetReq{"text": "/cost"}), 400, "needs_terminal")
	s.light.seq = []string{"running"}
	answer(t, s.reset("s3", resetReq{"text": "/context"}), 409, "refused", "", "command_needs_idle")
	assert.Equal(t, 1, s.keys.n())
}

// The mod's own route stays closed to every command: nothing there checks the list or the light.
func TestTypedSlash_TheModRouteStillRefuses(t *testing.T) {
	s := newSlashTyped(t)
	w := s.post("/api/conversations/claude/"+sid+"/submit", `{"text":"/context","client_msg_id":"d1"}`)
	errOf(t, w, http.StatusBadRequest, "needs_terminal")
	assert.Zero(t, s.asked)
}
