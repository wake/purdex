package nex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/module/agent"
)

// createProbe is the engine's POST /v1/executions handler: it records what it was handed.
type createProbe struct {
	called bool
	body   []byte
	cl     int64
	path   string
}

func (p *createProbe) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.called, p.cl, p.path = true, r.ContentLength, r.URL.Path
	p.body, _ = io.ReadAll(r.Body)
	w.WriteHeader(http.StatusAccepted)
}

func postCreate(t *testing.T, env *takebackEnv, next http.Handler, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/executions", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	env.m.handleCreateExecution(next).ServeHTTP(rec, req)
	return rec
}

func createBody(sid string) []byte {
	return []byte(`{"brief":"hi","resume_session_id":"` + sid + `"}`)
}

func terminalOwns(env *takebackEnv) {
	env.terminals.live = map[string][]agent.TerminalSession{tS: {{FrameID: "f", PaneID: "%9", AgentType: "cc", SessionID: tS, Verified: true}}}
}

func TestCreateWrap_PassesBodyThroughUnchanged(t *testing.T) {
	big := append([]byte(`{"brief":"`), bytes.Repeat([]byte("a"), createBodyMax)...)
	cases := map[string][]byte{
		"valid, free session": createBody(tS),
		"over the limit":      big,
		"not decodable":       []byte(`{"resume_session_id":`),
		"object then garbage": append(createBody(tS), []byte(` xx`)...),
		"not an object":       []byte(`[1,2]`),
		"empty body":          nil,
		"empty field":         []byte(`{"resume_session_id":""}`),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			env := newTakebackEnv(t)
			probe := &createProbe{}
			rec := postCreate(t, env, probe, body)
			if !probe.called || rec.Code != http.StatusAccepted {
				t.Fatalf("not handed down: called=%v code=%d", probe.called, rec.Code)
			}
			if !bytes.Equal(probe.body, body) || probe.cl != int64(len(body)) {
				t.Fatalf("body changed: got %d bytes (cl %d), want %d", len(probe.body), probe.cl, len(body))
			}
		})
	}
}

func TestCreateWrap_OwnedConversationIsRefused(t *testing.T) {
	t.Run("terminal owner → 409, engine not called", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		probe := &createProbe{}
		rec := postCreate(t, env, probe, createBody(tS))
		var got map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		if probe.called || rec.Code != 409 || got["code"] != "session_owned" || got["owner"] != "terminal" {
			t.Fatalf("called=%v code=%d body=%s", probe.called, rec.Code, rec.Body)
		}
	})
	t.Run("worker owner → 409", func(t *testing.T) {
		env := newTakebackEnv(t)
		env.store.listRows = append(env.store.listRows, row("01W", "idle", false, tS, "", 1))
		probe := &createProbe{}
		rec := postCreate(t, env, probe, createBody(tS))
		if probe.called || rec.Code != 409 || !strings.Contains(rec.Body.String(), `"owner":"worker"`) {
			t.Fatalf("called=%v code=%d body=%s", probe.called, rec.Code, rec.Body)
		}
	})
	t.Run("check fails → 503, engine not called", func(t *testing.T) {
		env := newTakebackEnv(t)
		env.terminals.err = errors.New("boom")
		probe := &createProbe{}
		rec := postCreate(t, env, probe, createBody(tS))
		if probe.called || rec.Code != 503 || !strings.Contains(rec.Body.String(), "owner_check_failed") {
			t.Fatalf("called=%v code=%d body=%s", probe.called, rec.Code, rec.Body)
		}
	})
	t.Run("no resume_session_id → no check", func(t *testing.T) {
		env := newTakebackEnv(t)
		probe := &createProbe{}
		postCreate(t, env, probe, []byte(`{"brief":"hi"}`))
		if !probe.called || env.terminals.Calls() != 0 {
			t.Fatalf("called=%v lookups=%d", probe.called, env.terminals.Calls())
		}
	})
}

// createBodyMax must equal the engine's own cap, which it only publishes in capabilities.
func TestCreateBodyMaxMatchesEngineCapabilities(t *testing.T) {
	f := newMountFixture(t)
	var caps struct {
		Send struct {
			MaxRequestBytes int `json:"max_request_bytes"`
		} `json:"send"`
	}
	f.doJSON(t, http.MethodGet, "/api/nex/v1/capabilities", nil, &caps)
	if caps.Send.MaxRequestBytes != createBodyMax {
		t.Fatalf("engine max_request_bytes = %d, createBodyMax = %d", caps.Send.MaxRequestBytes, createBodyMax)
	}
}

func TestCreateWrap_SessionIDIsNormalizedBeforeTheCheck(t *testing.T) {
	t.Run("upper-case id of an owned conversation → 409", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		probe := &createProbe{}
		rec := postCreate(t, env, probe, createBody(strings.ToUpper(tS)))
		if probe.called || rec.Code != 409 {
			t.Fatalf("called=%v code=%d", probe.called, rec.Code)
		}
	})
	t.Run("not a UUID → no check, handed down", func(t *testing.T) {
		env := newTakebackEnv(t)
		probe := &createProbe{}
		postCreate(t, env, probe, createBody("not-a-uuid"))
		if !probe.called || env.terminals.Calls() != 0 {
			t.Fatalf("called=%v lookups=%d", probe.called, env.terminals.Calls())
		}
	})
}

func TestCreateWrap_HoldsTheSessionLock(t *testing.T) {
	t.Run("lock held elsewhere → 409 transfer_in_progress", func(t *testing.T) {
		env := newTakebackEnv(t)
		if !env.m.locks.TryLock(sidLockKey(tS)) {
			t.Fatal("setup")
		}
		defer env.m.locks.Unlock(sidLockKey(tS))
		probe := &createProbe{}
		rec := postCreate(t, env, probe, createBody(strings.ToUpper(tS)))
		if probe.called || rec.Code != 409 || !strings.Contains(rec.Body.String(), "transfer_in_progress") || env.terminals.Calls() != 0 {
			t.Fatalf("called=%v code=%d body=%s", probe.called, rec.Code, rec.Body)
		}
	})
	t.Run("held while next runs, released after", func(t *testing.T) {
		env := newTakebackEnv(t)
		heldInside := false
		next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if env.m.locks.TryLock(sidLockKey(tS)) {
				env.m.locks.Unlock(sidLockKey(tS))
			} else {
				heldInside = true
			}
		})
		postCreate(t, env, next, createBody(tS))
		if !heldInside {
			t.Fatal("lock not held while next ran")
		}
		if !env.m.locks.TryLock(sidLockKey(tS)) {
			t.Fatal("lock not released")
		}
		env.m.locks.Unlock(sidLockKey(tS))
	})
}

type failingBody struct {
	head []byte
	read bool
}

var errMidRead = errors.New("mid-read failure")

func (b *failingBody) Read(p []byte) (int, error) {
	if b.read {
		return 0, errMidRead
	}
	b.read = true
	return copy(p, b.head), nil
}

// serve runs the wrapper over a body that yields head and then errMidRead.
func serveFailing(env *takebackEnv, head []byte) (got []byte, gotErr error, rec *httptest.ResponseRecorder) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got, gotErr = io.ReadAll(r.Body) })
	req := httptest.NewRequest(http.MethodPost, "/v1/executions", nil)
	req.Body = io.NopCloser(&failingBody{head: head})
	rec = httptest.NewRecorder()
	env.m.handleCreateExecution(next).ServeHTTP(rec, req)
	return
}

func TestCreateWrap_ReadsTheBodyAsTheEngineDoes(t *testing.T) {
	t.Run("garbage after the object, owned → 409", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		probe := &createProbe{}
		rec := postCreate(t, env, probe, append(createBody(tS), []byte(` xx`)...))
		if probe.called || rec.Code != 409 {
			t.Fatalf("called=%v code=%d", probe.called, rec.Code)
		}
	})
	t.Run("whole value then a read error, owned → 409", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		got, _, rec := serveFailing(env, createBody(tS))
		if got != nil || rec.Code != 409 {
			t.Fatalf("handed down (%q) or code=%d", got, rec.Code)
		}
	})
	t.Run("whole value then a read error, free → handed down with the same error", func(t *testing.T) {
		env := newTakebackEnv(t)
		head := createBody(tS)
		got, err, _ := serveFailing(env, head)
		if !bytes.Equal(got, head) || !errors.Is(err, errMidRead) {
			t.Fatalf("got %q err=%v", got, err)
		}
	})
	t.Run("half a value then a read error → handed down, no check", func(t *testing.T) {
		env := newTakebackEnv(t)
		head := []byte(`{"resume_session_id":"` + tS)
		got, err, _ := serveFailing(env, head)
		if !bytes.Equal(got, head) || !errors.Is(err, errMidRead) || env.terminals.Calls() != 0 {
			t.Fatalf("got %q err=%v lookups=%d", got, err, env.terminals.Calls())
		}
	})
	t.Run("over the cap with an owned id → handed down, no check", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		body := append([]byte(`{"resume_session_id":"`+tS+`","brief":"`), bytes.Repeat([]byte("a"), createBodyMax)...)
		probe := &createProbe{}
		postCreate(t, env, probe, body)
		if !probe.called || len(probe.body) != len(body) || env.terminals.Calls() != 0 {
			t.Fatalf("called=%v len=%d lookups=%d", probe.called, len(probe.body), env.terminals.Calls())
		}
	})
}

// The guard only counts where RegisterRoutes mounts it: in front of the engine's own POST, prefix stripped.
func TestCreateWrap_IsMountedInFrontOfTheEngine(t *testing.T) {
	env := newTakebackEnv(t)
	probe := &createProbe{}
	env.m.sys.handler = probe
	mux := http.NewServeMux()
	env.m.RegisterRoutes(mux)
	post := func() *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, RoutePrefix+"/v1/executions", bytes.NewReader(createBody(tS))))
		return rec
	}
	if rec := post(); rec.Code != http.StatusAccepted || probe.path != "/v1/executions" {
		t.Fatalf("free session: code=%d engine saw path %q", rec.Code, probe.path)
	}
	probe.called = false
	terminalOwns(env)
	if rec := post(); rec.Code != http.StatusConflict || probe.called {
		t.Fatalf("owned session: code=%d engine called=%v", rec.Code, probe.called)
	}
}

// readSpy is a body that records whether anyone read it.
type readSpy struct {
	r    io.Reader
	read chan struct{} // closed on the first Read
	once bool
}

func newSpy(b []byte) *readSpy { return &readSpy{r: bytes.NewReader(b), read: make(chan struct{})} }

func (s *readSpy) Read(p []byte) (int, error) {
	if !s.once {
		s.once = true
		close(s.read)
	}
	return s.r.Read(p)
}
func (s *readSpy) Close() error { return nil }
func (s *readSpy) wasRead() bool {
	select {
	case <-s.read:
		return true
	default:
		return false
	}
}

// fillSlots takes every large-body slot and gives them back at the end of the test.
func fillSlots(t *testing.T) {
	t.Helper()
	n := cap(createLargeSlots) - len(createLargeSlots)
	for i := 0; i < n; i++ {
		createLargeSlots <- struct{}{}
	}
	t.Cleanup(func() {
		for i := 0; i < n; i++ {
			<-createLargeSlots
		}
	})
}

// startCreate runs the wrapper in a goroutine over a body of the given declared length.
func startCreate(env *takebackEnv, ctx context.Context, spy *readSpy, cl int64, next http.Handler) (done chan struct{}, rec *httptest.ResponseRecorder) {
	req := httptest.NewRequest(http.MethodPost, "/v1/executions", nil).WithContext(ctx)
	req.Body, req.ContentLength = spy, cl
	rec = httptest.NewRecorder()
	done = make(chan struct{})
	go func() {
		defer close(done)
		env.m.handleCreateExecution(next).ServeHTTP(rec, req)
	}()
	return
}

func finished(done chan struct{}, d time.Duration) bool {
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

func TestCreateWrap_LargeBodiesWaitForASlot(t *testing.T) {
	for name, cl := range map[string]int64{"unknown length": -1, "over the early threshold": createEarlyThreshold + 1} {
		t.Run(name+": waits unread, runs once a slot frees", func(t *testing.T) {
			env := newTakebackEnv(t)
			fillSlots(t)
			probe := &createProbe{}
			spy := newSpy(createBody(tS))
			done, _ := startCreate(env, context.Background(), spy, cl, probe)
			if finished(done, 50*time.Millisecond) || spy.wasRead() || probe.called {
				t.Fatalf("should be waiting: read=%v called=%v", spy.wasRead(), probe.called)
			}
			<-createLargeSlots
			if !finished(done, 2*time.Second) || !probe.called {
				t.Fatal("did not run after a slot was freed")
			}
			createLargeSlots <- struct{}{}
		})
	}
	t.Run("cancelled while waiting → gone, unread, nothing written", func(t *testing.T) {
		env := newTakebackEnv(t)
		fillSlots(t)
		ctx, cancel := context.WithCancel(context.Background())
		probe := &createProbe{}
		spy := newSpy(createBody(tS))
		done, rec := startCreate(env, ctx, spy, -1, probe)
		time.Sleep(50 * time.Millisecond)
		cancel()
		if !finished(done, 2*time.Second) || spy.wasRead() || probe.called || rec.Body.Len() != 0 || rec.Code != 200 {
			t.Fatalf("read=%v called=%v body=%q code=%d", spy.wasRead(), probe.called, rec.Body, rec.Code)
		}
	})
	t.Run("small known length does not wait", func(t *testing.T) {
		env := newTakebackEnv(t)
		fillSlots(t)
		probe := &createProbe{}
		body := createBody(tS)
		done, _ := startCreate(env, context.Background(), newSpy(body), int64(len(body)), probe)
		if !finished(done, 2*time.Second) || !probe.called {
			t.Fatal("small request waited")
		}
	})
	t.Run("declared over the cap → handed down unread, no slot, no check", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		fillSlots(t)
		spy := newSpy(createBody(tS))
		var readAtNext bool
		next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { readAtNext = spy.wasRead() })
		done, _ := startCreate(env, context.Background(), spy, createBodyMax+1, next)
		if !finished(done, 2*time.Second) || readAtNext || env.terminals.Calls() != 0 {
			t.Fatalf("readAtNext=%v lookups=%d", readAtNext, env.terminals.Calls())
		}
	})
	t.Run("unknown length, really over the cap → read through, handed down whole, no check", func(t *testing.T) {
		env := newTakebackEnv(t)
		terminalOwns(env)
		body := append([]byte(`{"resume_session_id":"`+tS+`","brief":"`), bytes.Repeat([]byte("a"), createBodyMax)...)
		probe := &createProbe{}
		done, _ := startCreate(env, context.Background(), newSpy(body), -1, probe)
		if !finished(done, 20*time.Second) || !probe.called || len(probe.body) != len(body) || env.terminals.Calls() != 0 {
			t.Fatalf("called=%v len=%d lookups=%d", probe.called, len(probe.body), env.terminals.Calls())
		}
	})
	t.Run("slots are given back after a 409 and after a hand-down", func(t *testing.T) {
		env := newTakebackEnv(t)
		before := len(createLargeSlots)
		terminalOwns(env)
		done, rec := startCreate(env, context.Background(), newSpy(createBody(tS)), -1, &createProbe{})
		<-done
		if rec.Code != 409 || len(createLargeSlots) != before {
			t.Fatalf("409 path: code=%d slots=%d want %d", rec.Code, len(createLargeSlots), before)
		}
		env2 := newTakebackEnv(t)
		done, _ = startCreate(env2, context.Background(), newSpy(createBody(tS)), -1, &createProbe{})
		<-done
		if len(createLargeSlots) != before {
			t.Fatalf("hand-down path: slots=%d want %d", len(createLargeSlots), before)
		}
	})
}
