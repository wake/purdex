package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/module/agent"
	"github.com/wake/purdex/internal/slashcmds"
)

type fakeSlashSource struct {
	fakeExecOwners
	sc  convfeed.SlashContext
	ok  bool
	err error
}

func (f *fakeSlashSource) SlashContext(context.Context, string) (convfeed.SlashContext, bool, error) {
	return f.sc, f.ok, f.err
}

var fakeCLI = slashcmds.Answer{
	Commands: []slashcmds.Command{
		{Name: "clear", Builtin: true}, {Name: "context", Builtin: true, Hint: "[h]", Description: "d"}, {Name: "mcp", Builtin: true},
		{Name: "cost", Builtin: true}, {Name: "relay"}, {Name: "mine", Aliases: []string{"lead", "m"}},
	},
	Models: []slashcmds.Model{
		{Value: "default", Name: "Default"}, {Value: "opus", Name: "Opus", Efforts: []string{"low", "high"}},
		{Value: "haiku", Name: "Haiku"}, {Value: "old-1", Name: "Old", Overflow: true},
	},
}

type slashEnv struct {
	*env
	asked []slashcmds.Options
	qErr  error
}

// newSlashEnv: a terminal session "s1" running Claude Code in /term, execution "E1" in /work, and a fake CLI.
func newSlashEnv(t *testing.T) (*slashEnv, *fakeSlashSource) {
	t.Helper()
	e := &slashEnv{env: newEnv(t)}
	e.mod.core.Cfg.Nex.ClaudeBin = "/fake/claude"
	e.mod.td = &typedDeps{owners: tResolver{found: true, owner: agent.PaneOwner{AgentType: "cc", SessionID: sid, TmuxPaneID: "%1", Cwd: "/term"}}}
	e.mod.slash.Query = func(_ context.Context, o slashcmds.Options) (slashcmds.Answer, error) {
		e.asked = append(e.asked, o)
		return fakeCLI, e.qErr
	}
	src := &fakeSlashSource{sc: convfeed.SlashContext{Cwd: "/work"}, ok: true}
	e.mod.core.Registry.Register(convfeed.ExecOwnerKey, src)
	return e, src
}

type slashBody struct {
	Commands []struct {
		Name, Hint, Description string
		Aliases                 []string
	}
	Models []struct {
		Value, Name string
		Efforts     []string
	}
}

func (e *slashEnv) ok(url string) (slashBody, []string, string) {
	e.t.Helper()
	w := e.get(url)
	if w.Code != http.StatusOK {
		e.t.Fatalf("%s = %d %s", url, w.Code, w.Body)
	}
	var b slashBody
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil {
		e.t.Fatal(err)
	}
	var names []string
	for _, c := range b.Commands {
		names = append(names, c.Name)
	}
	return b, names, w.Body.String()
}

func TestSlashCommandsTerminal(t *testing.T) {
	e, _ := newSlashEnv(t)
	b, names, raw := e.ok("/api/slash-commands?session=s1")
	if want := []string{"clear", "context", "mine"}; !slices.Equal(names, want) {
		t.Errorf("commands = %q, want %q", names, want)
	}
	if len(b.Commands) != 3 || b.Commands[1].Hint != "[h]" || b.Commands[1].Description != "d" || !slices.Equal(b.Commands[2].Aliases, []string{"m"}) {
		t.Errorf("fields = %+v", b.Commands)
	}
	if len(b.Models) != 2 || b.Models[0].Value != "opus" || b.Models[0].Name != "Opus" || !slices.Equal(b.Models[0].Efforts, []string{"low", "high"}) || b.Models[1].Value != "haiku" {
		t.Errorf("models = %+v", b.Models)
	}
	for _, no := range []string{"null", "old-1", "default\"", "account", "overflow"} {
		if strings.Contains(raw, no) {
			t.Errorf("the answer holds %q: %s", no, raw)
		}
	}
	if len(e.asked) != 1 || e.asked[0].Cwd != "/term" || e.asked[0].Sources != slashcmds.SourcesUser || e.asked[0].Bin != "/fake/claude" {
		t.Errorf("asked %d times: %q %q %q", len(e.asked), e.asked[0].Cwd, e.asked[0].Sources, e.asked[0].Bin)
	}
	e.ok("/api/slash-commands?session=s1")
	if len(e.asked) != 1 {
		t.Errorf("asked %d times, want the cached answer", len(e.asked))
	}
}

func TestSlashCommandsExecution(t *testing.T) {
	for inherits, sources := range map[bool]string{false: "", true: slashcmds.SourcesUser} {
		e, src := newSlashEnv(t)
		src.sc.InheritsSettings = inherits
		_, names, _ := e.ok("/api/slash-commands?execution=E1")
		if want := []string{"context", "mcp", "mine"}; !slices.Equal(names, want) {
			t.Errorf("commands = %q, want %q", names, want)
		}
		if len(e.asked) != 1 || e.asked[0].Cwd != "/work" || e.asked[0].Sources != sources {
			t.Errorf("inherits %v: asked %d times, sources %q", inherits, len(e.asked), e.asked[0].Sources)
		}
	}
}

func TestSlashCommandsConfined(t *testing.T) {
	e, src := newSlashEnv(t)
	src.sc.Confined = true
	_, _, raw := e.ok("/api/slash-commands?execution=E1")
	if strings.TrimSpace(raw) != `{"commands":[],"models":[]}` || len(e.asked) != 0 {
		t.Errorf("confined = %s, asked %d times", raw, len(e.asked))
	}
}

// A list with nothing in it is still two arrays.
func TestSlashCommandsEmptyAnswer(t *testing.T) {
	e, _ := newSlashEnv(t)
	e.mod.slash.Query = func(context.Context, slashcmds.Options) (slashcmds.Answer, error) { return slashcmds.Answer{}, nil }
	if _, _, raw := e.ok("/api/slash-commands?session=s1"); strings.TrimSpace(raw) != `{"commands":[],"models":[]}` {
		t.Errorf("empty = %s", raw)
	}
}

func TestSlashCommandsRefusals(t *testing.T) {
	for _, c := range []struct {
		name, url string
		setup     func(*testing.T, *slashEnv, *fakeSlashSource)
		status    int
		code      string
	}{
		{"neither", "", nil, 400, "bad_request"},
		{"both", "?session=s1&execution=E1", nil, 400, "bad_request"},
		{"no claude in the session", "?session=s1", func(_ *testing.T, e *slashEnv, _ *fakeSlashSource) { e.mod.td = &typedDeps{owners: tResolver{}} }, 409, "not_claude"},
		{"no such execution", "?execution=E1", func(_ *testing.T, _ *slashEnv, s *fakeSlashSource) { s.ok = false }, 404, "execution_not_found"},
		{"the row cannot be read", "?execution=E1", func(_ *testing.T, _ *slashEnv, s *fakeSlashSource) { s.err = errors.New("x") }, 503, "commands_unavailable"},
		{"no nex", "?execution=E1", func(_ *testing.T, e *slashEnv, _ *fakeSlashSource) {
			e.mod.core.Registry.Register(convfeed.ExecOwnerKey, &fakeExecOwners{})
		}, 503, "commands_unavailable"},
		{"no working directory", "?execution=E1", func(_ *testing.T, _ *slashEnv, s *fakeSlashSource) { s.sc.Cwd = "" }, 503, "commands_unavailable"},
		{"no claude binary", "?execution=E1", func(t *testing.T, e *slashEnv, _ *fakeSlashSource) {
			e.mod.core.Cfg.Nex.ClaudeBin = ""
			t.Setenv("PATH", t.TempDir())
		}, 503, "commands_unavailable"},
		{"the query fails", "?execution=E1", func(_ *testing.T, e *slashEnv, _ *fakeSlashSource) { e.qErr = errors.New("boom") }, 503, "commands_unavailable"},
	} {
		t.Run(c.name, func(t *testing.T) {
			e, src := newSlashEnv(t)
			if c.setup != nil {
				c.setup(t, e, src)
			}
			w := e.get("/api/slash-commands" + c.url)
			var body struct{ Error string }
			_ = json.Unmarshal(w.Body.Bytes(), &body)
			if w.Code != c.status || body.Error != c.code {
				t.Errorf("= %d %s, want %d %s", w.Code, w.Body, c.status, c.code)
			}
		})
	}
}

// A stop ends the query, so a request waiting on it does not use up the shutdown's time.
func TestSlashCommandsEndWithTheModule(t *testing.T) {
	e, _ := newSlashEnv(t)
	started := make(chan struct{})
	e.mod.slash.Query = func(ctx context.Context, _ slashcmds.Options) (slashcmds.Answer, error) {
		close(started)
		<-ctx.Done()
		return slashcmds.Answer{}, ctx.Err()
	}
	if err := e.mod.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	code := make(chan int, 1)
	go func() { code <- e.get("/api/slash-commands?execution=E1").Code }()
	<-started
	if err := e.mod.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case c := <-code:
		if c != http.StatusServiceUnavailable {
			t.Errorf("= %d", c)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the request outlived the module")
	}
}
