package tmux

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// --- Fake Executor (test double) ---

type RawKeysCall struct {
	Target string
	Keys   []string
}

type KeysCall struct {
	Target string
	Keys   string
}

type SetWindowOptionCall struct {
	Target string
	Option string
	Value  string
	Global bool
}

type PasteCall struct {
	Target string
	Text   string
}

// KillIfInstanceCall is one KillSessionIfInstance call as the fake saw it,
// recorded whether it killed, refused or failed.
type KillIfInstanceCall struct {
	SessionID string
	Expected  string
}

type FakeExecutor struct {
	mu                   sync.Mutex
	sessions             map[string]TmuxSession // keyed by name for O(1) lookup
	sessionOrder         []string               // insertion order of session names
	nextID               int                    // auto-incrementing ID counter
	paneCommands         map[string]string      // target → command name
	paneCommandCalls     map[string]int         // target → PaneCurrentCommand call count
	activePaneMetadata   map[string]TmuxPaneMetadata
	activePaneMetaErrors map[string]error
	// activePaneMetaHook runs after each ActivePaneMetadata read, outside the
	// lock. It is the seam for "the world moved while the daemon was reading
	// metadata" — a tmux server restart being the case that matters.
	activePaneMetaHook func(sessionName string)
	// readHook runs at the start of every ListSessions / ActivePaneMetadata /
	// ListAllPanes call with the caller's context; see SetReadHook.
	readHook ReadHook
	// createHook runs at the start of every HasSessionContext /
	// NewSessionContext call with the caller's context; see SetCreateHook.
	createHook ReadHook
	// instance is the fake server's generation, the value SendKeysIfInstance
	// compares against. Tests move it to model a restart.
	instance             string
	paneContents         map[string]string   // target → captured text
	paneContentByRange   map[string][]string // target → per-line slice (for CapturePaneRange / CapturePaneTopLines)
	paneChildren         map[string][]string // target → child command names
	paneDescendants      map[string][]string // target → recursive descendant command names
	panePIDs             map[string]string   // target → pane pid
	activePanePIDs       map[string]string   // target → active pane pid
	paneSessions         map[string]string   // target → session name
	paneSessionIDs       map[string]string   // target → session id ("$N")
	paneCwds             map[string]string   // target → pane_current_path
	paneSizes            map[string][2]int   // target → [cols, rows]
	rawKeysCalls         []RawKeysCall
	keysCalls            []KeysCall
	pasteCalls           []PasteCall
	autoResizeCalls      []string              // targets passed to ResizeWindowAuto
	setWindowOptionCalls []SetWindowOptionCall // calls to SetWindowOption
	windowOptions        map[string]string
	windowSizeSet        bool
	windowSizeCols       uint16
	windowSizeRows       uint16
	windowSizeErr        error
	windowSizeBlock      bool
	statusRowsSet        bool
	statusRows           uint16
	// Server/global options live in their own map. Sharing windowOptions
	// would let a caller that reaches for ShowWindowOption find a value only
	// ShowGlobalOption can really read, and hide the bug.
	globalOptions         map[string]string
	globalOptionErrs      map[string]error
	globalOptionDelays    map[string]time.Duration
	showGlobalOptionCalls []string
	paneIDs               []string        // global pane id list for HasPane
	hasPaneErr            error           // simulated transient tmux error for HasPane
	listAllPanesErr       error           // returned by ListAllPanes when non-nil
	placementsErr         error           // returned by ListPanePlacements when non-nil
	ambiguousPanes        map[string]bool // panes ListPanePlacements reports Ambiguous
	listCallCount         int             // how many times ListSessions was called
	HooksOutput           string          // returned by ShowHooksGlobal
	hookSets              []string        // events passed to SetHookGlobal, failed calls included
	hookSetErr            error           // returned by SetHookGlobal when non-nil
	FailSendKeys          bool            // if true, SendKeysRaw returns an error
	FailPasteText         bool            // if true, PasteText returns an error
	FailKillIfInstance    bool            // if true, KillSessionIfInstance returns an error (nothing killed)
	killIfInstanceCalls   []KillIfInstanceCall
	tags                  map[string]map[string]string // session name → user option → value
	sessionEnv            map[string][]string          // session name → the -e entries it was created with
	FailSetTag            bool                         // NewSessionTaggedContext makes the session, then fails its set-option
	paneIdentityErr       error                        // SetPaneIdentityErr: every PaneIdentity fails with it
	// ForceNewSessionCwd, when non-empty, is the cwd NewSession records for the
	// new session instead of the one it was asked for — test-only. It models
	// the one thing real tmux does that no error surfaces: `new-session -c
	// <dir>` on a directory it cannot use silently starts the session in $HOME,
	// so `#{session_path}` comes back as somewhere nobody asked for.
	ForceNewSessionCwd string
	// hookCalls is every SetHookGlobal / RemoveHookGlobal in completion
	// order, as "set <event>" / "remove <event>".
	hookCalls []string
	// hookSetEntered / hookSetRelease gate SetHookGlobal; see
	// SetHookGlobalGate.
	hookSetEntered chan<- struct{}
	hookSetRelease <-chan struct{}
	// serverState is what ServerState/TmuxAlive report; the zero value is
	// ServerUp, a running server.
	serverState ServerState
}

func NewFakeExecutor() *FakeExecutor {
	return &FakeExecutor{
		sessions:             make(map[string]TmuxSession),
		paneCommands:         make(map[string]string),
		paneCommandCalls:     make(map[string]int),
		activePaneMetadata:   make(map[string]TmuxPaneMetadata),
		activePaneMetaErrors: make(map[string]error),
		paneContents:         make(map[string]string),
		paneContentByRange:   make(map[string][]string),
		paneChildren:         make(map[string][]string),
		paneDescendants:      make(map[string][]string),
		panePIDs:             make(map[string]string),
		activePanePIDs:       make(map[string]string),
		paneSessions:         make(map[string]string),
		paneSessionIDs:       make(map[string]string),
		paneCwds:             make(map[string]string),
		paneSizes:            make(map[string][2]int),
		windowOptions:        make(map[string]string),
		globalOptions:        make(map[string]string),
		globalOptionErrs:     make(map[string]error),
		globalOptionDelays:   make(map[string]time.Duration),
	}
}

// AddSession adds a session with an auto-assigned ID ($0, $1, …).
func (f *FakeExecutor) AddSession(name, cwd string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := fmt.Sprintf("$%d", f.nextID)
	f.nextID++
	f.sessions[name] = TmuxSession{ID: id, Name: name, Cwd: cwd}
	f.sessionOrder = append(f.sessionOrder, name)
}

// SetSessionCreated sets a session's #{session_created} (unix seconds) for tests.
func (f *FakeExecutor) SetSessionCreated(name string, unix int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[name]; ok {
		s.Created = unix
		f.sessions[name] = s
	}
}

// SetSessionControl marks a session as the daemon's control session (TmuxSession.Control) for tests.
func (f *FakeExecutor) SetSessionControl(name string, control bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.sessions[name]; ok {
		s.Control = control
		f.sessions[name] = s
	}
}

// AddSessionWithID adds a session with an explicit ID (for test control).
func (f *FakeExecutor) AddSessionWithID(id, name, cwd string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions[name] = TmuxSession{ID: id, Name: name, Cwd: cwd}
	f.sessionOrder = append(f.sessionOrder, name)
}

func (f *FakeExecutor) ListSessions(ctx context.Context) ([]TmuxSession, error) {
	if err := f.beginRead(ctx, ReadListSessions, ""); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listCallCount++
	out := make([]TmuxSession, 0, len(f.sessionOrder))
	for _, name := range f.sessionOrder {
		if s, ok := f.sessions[name]; ok {
			out = append(out, s)
		}
	}
	return out, nil
}

func (f *FakeExecutor) SetActivePaneMetadata(sessionName string, metadata TmuxPaneMetadata) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activePaneMetadata[sessionName] = metadata
	delete(f.activePaneMetaErrors, sessionName)
}

func (f *FakeExecutor) SetActivePaneMetadataError(sessionName string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activePaneMetaErrors[sessionName] = err
	delete(f.activePaneMetadata, sessionName)
}

// SetActivePaneMetadataHook installs a callback run after every
// ActivePaneMetadata read, with the fake's lock released so the callback may
// mutate it. On the real thing this read is several tmux subprocesses, which
// is where a server restart has time to land.
func (f *FakeExecutor) SetActivePaneMetadataHook(fn func(sessionName string)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activePaneMetaHook = fn
}

// SetInstance sets the fake server's generation. Changing it models a tmux
// server restart: the sessions stay (a new server mints the same ids), but
// nothing that was authorised against the old generation may still act.
func (f *FakeExecutor) SetInstance(v string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.instance = v
}

// Instance reads the fake server's generation. Assign it as a module's
// `tmuxInstanceFn` so the daemon and the executor sample one world.
func (f *FakeExecutor) Instance() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.instance
}

func (f *FakeExecutor) ActivePaneMetadata(ctx context.Context, sessionName string) (TmuxPaneMetadata, error) {
	if err := f.beginRead(ctx, ReadPaneMetadata, sessionName); err != nil {
		return TmuxPaneMetadata{}, err
	}
	metadata, err := f.readActivePaneMetadata(sessionName)
	if hook := f.metadataHook(); hook != nil {
		hook(sessionName)
	}
	return metadata, err
}

// ReadOp names the bounded read a ReadHook is called for.
type ReadOp string

const (
	ReadListSessions ReadOp = "list-sessions"
	ReadPaneMetadata ReadOp = "pane-metadata"
	ReadListAllPanes ReadOp = "list-all-panes"
	// ReadListPanePlacements is ListPanePlacements, the batched pid + session
	// name read.
	ReadListPanePlacements ReadOp = "list-pane-placements"
)

// ReadHook runs at the start of every FakeExecutor ListSessions /
// ActivePaneMetadata / ListAllPanes call, outside the fake's lock, with the
// caller's context. target is the session name for ReadPaneMetadata and "" for
// ReadListSessions and ReadListAllPanes. A non-nil error is what the read
// returns — the seam for "this tmux read hangs until its deadline" (#1293).
type ReadHook func(ctx context.Context, op ReadOp, target string) error

// SetReadHook installs (or, with nil, removes) the read hook.
func (f *FakeExecutor) SetReadHook(fn ReadHook) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.readHook = fn
}

// BlockReadsUntil returns a ReadHook that parks every matching read until
// release is closed or the read's context ends — in which case the read
// fails with ctx.Err(), as the real executor's killed read does. A nil match
// blocks every read.
func BlockReadsUntil(release <-chan struct{}, match func(op ReadOp, target string) bool) ReadHook {
	return func(ctx context.Context, op ReadOp, target string) error {
		if match != nil && !match(op, target) {
			return nil
		}
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// Ops a create hook is called for (SetCreateHook).
const (
	OpHasSession ReadOp = "has-session"
	OpNewSession ReadOp = "new-session"
)

// SetCreateHook installs (or, with nil, removes) the hook run at the start of
// every HasSessionContext / NewSessionContext call, outside the fake's lock,
// with the caller's context; target is the session name. A non-nil error is
// what the call returns and — for new-session — nothing is created, unless
// the hook created the session itself (fake.NewSession) to model a tmux
// server that made it while the client was being killed. It is separate from
// the read hook so a test that parks list reads does not also park creates.
func (f *FakeExecutor) SetCreateHook(fn ReadHook) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createHook = fn
}

// beginCreateOp is beginRead for the create hook.
func (f *FakeExecutor) beginCreateOp(ctx context.Context, op ReadOp, target string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.mu.Lock()
	hook := f.createHook
	f.mu.Unlock()
	if hook != nil {
		return hook(ctx, op, target)
	}
	return nil
}

// beginRead models the real executor's context handling: a read whose
// context has already ended never runs, and the hook sees the context.
func (f *FakeExecutor) beginRead(ctx context.Context, op ReadOp, target string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.mu.Lock()
	hook := f.readHook
	f.mu.Unlock()
	if hook != nil {
		return hook(ctx, op, target)
	}
	return nil
}

func (f *FakeExecutor) metadataHook() func(string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.activePaneMetaHook
}

func (f *FakeExecutor) readActivePaneMetadata(sessionName string) (TmuxPaneMetadata, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err, ok := f.activePaneMetaErrors[sessionName]; ok {
		return TmuxPaneMetadata{}, err
	}
	metadata, ok := f.activePaneMetadata[sessionName]
	if !ok {
		return TmuxPaneMetadata{}, fmt.Errorf("active pane metadata not configured for %s", sessionName)
	}
	metadata.SessionID = sanitizeTmuxMetadata(metadata.SessionID)
	metadata.SessionName = sanitizeTmuxMetadata(metadata.SessionName)
	metadata.WindowID = sanitizeTmuxMetadata(metadata.WindowID)
	metadata.PaneID = sanitizeTmuxMetadata(metadata.PaneID)
	metadata.PaneTitle = sanitizeTmuxMetadata(metadata.PaneTitle)
	metadata.WindowName = sanitizeTmuxMetadata(metadata.WindowName)
	metadata.PaneCurrentCommand = sanitizeTmuxMetadata(metadata.PaneCurrentCommand)
	return metadata, nil
}

// ListCallCount returns how many times ListSessions was called.
func (f *FakeExecutor) ListCallCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.listCallCount
}

// NewSession creates a session with an auto-assigned ID.
func (f *FakeExecutor) NewSession(name, cwd string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ForceNewSessionCwd != "" {
		cwd = f.ForceNewSessionCwd
	}
	id := fmt.Sprintf("$%d", f.nextID)
	f.nextID++
	f.sessions[name] = TmuxSession{ID: id, Name: name, Cwd: cwd}
	f.sessionOrder = append(f.sessionOrder, name)
	return nil
}

// NewSessionContext is NewSession behind the create hook.
func (f *FakeExecutor) NewSessionContext(ctx context.Context, name, cwd string, env ...string) error {
	if err := validateEnv(env); err != nil {
		return err
	}
	if err := f.beginCreateOp(ctx, OpNewSession, name); err != nil {
		return err
	}
	if err := f.NewSession(name, cwd); err != nil {
		return err
	}
	f.mu.Lock()
	if f.sessionEnv == nil {
		f.sessionEnv = map[string][]string{}
	}
	f.sessionEnv[name] = append([]string(nil), env...) // a name made again gets only its own entries
	f.mu.Unlock()
	return nil
}

// SessionEnv is the -e entries the session was created with.
func (f *FakeExecutor) SessionEnv(name string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sessionEnv[name]...)
}

func (f *FakeExecutor) SessionEnvValue(name, key string) (string, bool, error) {
	for _, e := range f.SessionEnv(name) {
		if v, ok := strings.CutPrefix(e, key+"="); ok {
			return v, true, nil
		}
	}
	return "", false, nil
}

// NewSessionTaggedContext is NewSessionContext plus the session's user option,
// answering the new session's id and the fake's instance. With FailSetTag the
// session is made and the set-option fails, as one invocation whose second
// command errs: the id is still answered.
func (f *FakeExecutor) NewSessionTaggedContext(ctx context.Context, name, cwd, option, value string, env ...string) (string, string, error) {
	if err := f.NewSessionContext(ctx, name, cwd, env...); err != nil {
		return "", "", err
	}
	f.mu.Lock()
	id, inst := f.sessions[name].ID, f.instance
	f.mu.Unlock()
	if f.FailSetTag {
		return id, inst, fmt.Errorf("set-option: simulated failure")
	}
	f.SetSessionTag(name, option, value)
	return id, inst, nil
}

// SetSessionTag sets a session user option, as `set-option -t` would.
func (f *FakeExecutor) SetSessionTag(name, option, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tags == nil {
		f.tags = map[string]map[string]string{}
	}
	if f.tags[name] == nil {
		f.tags[name] = map[string]string{}
	}
	f.tags[name][option] = value
}

// PaneIdentity answers for a live session's active pane (SetActivePaneMetadata,
// else pane %N of session $N) named by its pane id, "=<name>:" or "$N:", with
// the current instance, the session's option and the pane's SetPaneCwd
// directory. A target it does not hold is ErrNoSession, as real tmux's empty
// answer is; SetPaneIdentityErr makes every read fail otherwise.
func (f *FakeExecutor) PaneIdentity(_ context.Context, target, option string) (PaneIdentity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.paneIdentityErr != nil {
		return PaneIdentity{}, f.paneIdentityErr
	}
	for name, s := range f.sessions {
		md, ok := f.activePaneMetadata[name]
		if !ok {
			md = TmuxPaneMetadata{SessionID: s.ID, PaneID: "%" + strings.TrimPrefix(s.ID, "$")}
		}
		if target == md.PaneID || target == "="+name+":" || target == s.ID+":" {
			return PaneIdentity{Instance: f.instance, SessionID: md.SessionID, PaneID: md.PaneID,
				Tag: f.tags[name][option], Cwd: f.paneCwds[md.PaneID]}, nil
		}
	}
	return PaneIdentity{}, fmt.Errorf("fake: can't find pane %s: %w", target, ErrNoSession)
}

// SetPaneIdentityErr makes every PaneIdentity fail with err (nil: answer again).
func (f *FakeExecutor) SetPaneIdentityErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneIdentityErr = err
}

func (f *FakeExecutor) KillSession(name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.sessions[name]; !ok {
		return ErrNoSession
	}
	delete(f.sessions, name)
	// Remove from insertion-order slice.
	for i, n := range f.sessionOrder {
		if n == name {
			f.sessionOrder = append(f.sessionOrder[:i], f.sessionOrder[i+1:]...)
			break
		}
	}
	return nil
}

// KillSessionIfInstance models the real contract: the generation is compared
// by the same "server" that would perform the kill, so a refusal touches
// nothing; a match kills the session with that ID. Every call is recorded.
func (f *FakeExecutor) KillSessionIfInstance(sessionID, expectedInstance string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.killIfInstanceCalls = append(f.killIfInstanceCalls, KillIfInstanceCall{SessionID: sessionID, Expected: expectedInstance})
	if f.FailKillIfInstance {
		return false, fmt.Errorf("kill-session: simulated failure")
	}
	if expectedInstance == "" || expectedInstance != f.instance {
		return false, nil
	}
	for i, name := range f.sessionOrder {
		s, ok := f.sessions[name]
		if !ok || s.ID != sessionID {
			continue
		}
		delete(f.sessions, name)
		f.sessionOrder = append(f.sessionOrder[:i], f.sessionOrder[i+1:]...)
		return true, nil
	}
	return false, fmt.Errorf("kill-session %s: %w", sessionID, ErrNoSession)
}

// KillSessionIfTagged models the real contract: generation and tag are compared where the kill happens (here, under the fake's
// lock), a value that is no spawn op id is refused, a decline touches nothing. Every call is recorded with the instance check.
func (f *FakeExecutor) KillSessionIfTagged(sessionID, expectedInstance, option, value string) (bool, error) {
	if !userOptionPattern.MatchString(option) {
		return false, fmt.Errorf("tmux kill-session: %q is not a user option name", option)
	}
	if !spawnOpValuePattern.MatchString(value) {
		return false, fmt.Errorf("tmux kill-session: %q is not a spawn op id", value)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.killIfInstanceCalls = append(f.killIfInstanceCalls, KillIfInstanceCall{SessionID: sessionID, Expected: expectedInstance})
	if f.FailKillIfInstance {
		return false, fmt.Errorf("kill-session: simulated failure")
	}
	if expectedInstance == "" || expectedInstance != f.instance {
		return false, nil
	}
	for i, name := range f.sessionOrder {
		s, ok := f.sessions[name]
		if !ok || s.ID != sessionID {
			continue
		}
		if f.tags[name][option] != value {
			return false, nil
		}
		delete(f.sessions, name)
		delete(f.tags, name)
		f.sessionOrder = append(f.sessionOrder[:i], f.sessionOrder[i+1:]...)
		return true, nil
	}
	return false, fmt.Errorf("kill-session %s: %w", sessionID, ErrNoSession)
}

// KillIfInstanceCalls returns every KillSessionIfInstance call so far.
func (f *FakeExecutor) KillIfInstanceCalls() []KillIfInstanceCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]KillIfInstanceCall(nil), f.killIfInstanceCalls...)
}

func (f *FakeExecutor) RenameSession(oldName, newName string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.sessions[oldName]
	if !ok {
		return ErrNoSession
	}
	delete(f.sessions, oldName)
	s.Name = newName
	f.sessions[newName] = s
	for i, n := range f.sessionOrder {
		if n == oldName {
			f.sessionOrder[i] = newName
			break
		}
	}
	return nil
}

func (f *FakeExecutor) HasSession(name string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.sessions[name]
	return ok
}

// HasSessionContext is HasSession behind the create hook.
func (f *FakeExecutor) HasSessionContext(ctx context.Context, name string) (bool, error) {
	if err := f.beginCreateOp(ctx, OpHasSession, name); err != nil {
		return false, err
	}
	return f.HasSession(name), nil
}

// HasPane reports whether paneID exists in the fake's recorded pane list.
// Tests register panes via SetPanes (or the existing per-target maps). Empty
// paneID returns false without lookup, matching RealExecutor semantics.
func (f *FakeExecutor) HasPane(paneID string) (bool, error) {
	if paneID == "" {
		return false, nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hasPaneErr != nil {
		return false, f.hasPaneErr
	}
	for _, id := range f.paneIDs {
		if id == paneID {
			return true, nil
		}
	}
	return false, nil
}

// SetHasPaneError configures the fake to surface this error from the next
// HasPane invocations until cleared (passing nil clears). Used by tests
// that exercise the round-4 transient-tmux-error semantics — pane
// existence is unknown rather than confirmed-absent.
func (f *FakeExecutor) SetHasPaneError(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hasPaneErr = err
}

// SetPanes replaces the fake's known pane id list. Used by tests that rely
// on HasPane (e.g. ProbeIntent ProcessDead detector integration tests).
func (f *FakeExecutor) SetPanes(paneIDs []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneIDs = append(f.paneIDs[:0:0], paneIDs...)
}

func (f *FakeExecutor) SendKeys(target, keys string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keysCalls = append(f.keysCalls, KeysCall{Target: target, Keys: keys})
	return nil
}

func (f *FakeExecutor) KeysSent() []KeysCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.keysCalls
}

func (f *FakeExecutor) SendKeysRaw(target string, keys ...string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rawKeysCalls = append(f.rawKeysCalls, RawKeysCall{Target: target, Keys: keys})
	if f.FailSendKeys {
		return fmt.Errorf("send-keys: simulated failure")
	}
	return nil
}

// SendKeysIfInstance models the real contract: the generation is compared by
// the same "server" that would deliver the keys, so a refusal records nothing
// at all. An empty expectation matches nothing — unknown authorises no
// keystroke (spec §4.6.2).
func (f *FakeExecutor) SendKeysIfInstance(sessionID, expectedInstance string, keys ...string) (bool, error) {
	return f.SendKeysIfInstanceTarget(sessionID, "", expectedInstance, keys...)
}

// SendKeysIfInstanceTarget records the windowed target (`$N:<window>`) so a
// test can assert the send named the pane its liveness checks read.
func (f *FakeExecutor) SendKeysIfInstanceTarget(sessionID, window, expectedInstance string, keys ...string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.FailSendKeys {
		return false, fmt.Errorf("send-keys: simulated failure")
	}
	if expectedInstance == "" || expectedInstance != f.instance {
		return false, nil
	}
	f.rawKeysCalls = append(f.rawKeysCalls, RawKeysCall{Target: sessionID + ":" + window, Keys: keys})
	return true, nil
}

// SendKeysIfInstanceAndShell models the real contract: the generation and the pane's foreground command (SetPaneCommand on
// the target "<sessionID>:") are both judged at the moment of the send, generation first; a refusal records nothing. A pane
// with no command set counts as a shell prompt.
func (f *FakeExecutor) SendKeysIfInstanceAndShell(sessionID, expectedInstance string, keys ...string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.FailSendKeys {
		return fmt.Errorf("send-keys: simulated failure")
	}
	if expectedInstance == "" || expectedInstance != f.instance {
		return ErrGenerationMismatch
	}
	if cmd, ok := f.paneCommands[sessionID+":"]; ok && !IsShellCommand(cmd) {
		return ErrPaneBusy
	}
	f.rawKeysCalls = append(f.rawKeysCalls, RawKeysCall{Target: sessionID + ":", Keys: keys})
	return nil
}

func (f *FakeExecutor) PasteText(target, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pasteCalls = append(f.pasteCalls, PasteCall{Target: target, Text: text})
	if f.FailPasteText {
		return fmt.Errorf("paste-buffer: simulated failure")
	}
	return nil
}

func (f *FakeExecutor) PastesSent() []PasteCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pasteCalls
}

func (f *FakeExecutor) RawKeysSent() []RawKeysCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.rawKeysCalls
}

func (f *FakeExecutor) SetPaneCommand(target, cmd string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneCommands[target] = cmd
}

func (f *FakeExecutor) SetPaneContent(target, content string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneContents[target] = content
}

func (f *FakeExecutor) SetPaneChildren(target string, cmds []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneChildren[target] = cmds
}

func (f *FakeExecutor) SetPaneDescendants(target string, cmds []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneDescendants[target] = cmds
}

func (f *FakeExecutor) SetPanePID(target, pid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.panePIDs[target] = pid
}

func (f *FakeExecutor) SetPaneSessionName(target, session string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneSessions[target] = session
}

func (f *FakeExecutor) PaneSessionName(target string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if session, ok := f.paneSessions[target]; ok {
		return session, nil
	}
	return "", fmt.Errorf("pane session not configured for %s", target)
}

// PaneSessionNameCtx is PaneSessionName that gives up when ctx has ended, as a real tmux child killed by it would.
func (f *FakeExecutor) PaneSessionNameCtx(ctx context.Context, target string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return f.PaneSessionName(target)
}

// SetPaneSessionID is a seam of its own, not a side effect of
// SetPaneSessionName: the id and the name are separate facts about a pane, a
// session keeps its id across a rename, and RenameSession (which preserves ids)
// touches neither map. A test can therefore make the two disagree, which is
// what a rename swap looks like from a pane's point of view.
func (f *FakeExecutor) SetPaneSessionID(target, sessionID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneSessionIDs[target] = sessionID
}

// ForgetPaneSessionID makes PaneSessionID start failing for a pane it was
// previously told about — the shape of a pane that has gone away, or of a tmux
// round trip that could not be completed, in the middle of a request that
// already read it once.
func (f *FakeExecutor) ForgetPaneSessionID(target string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.paneSessionIDs, target)
}

func (f *FakeExecutor) PaneSessionID(ctx context.Context, target string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if id, ok := f.paneSessionIDs[target]; ok {
		return id, nil
	}
	return "", fmt.Errorf("pane session id not configured for %s", target)
}

// ListAllPanes lists the panes the fake knows a session id for, so a test
// arranges the listing with SetPaneSessionID / ForgetPaneSessionID exactly as
// it arranges PaneSessionID, and each pane's pid resolves as ActivePanePID's
// does. Rows are sorted by pane id because map order is random and a test
// must not depend on it.
func (f *FakeExecutor) ListAllPanes(ctx context.Context) ([]PaneLocation, error) {
	if err := f.beginRead(ctx, ReadListAllPanes, ""); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	// A deadline can pass while the hook or the lock waits. The real executor's
	// bounded read ends there, so the caller must not get a listing it has
	// stopped waiting for.
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if f.listAllPanesErr != nil {
		return nil, f.listAllPanesErr
	}
	var panes []PaneLocation
	for paneID, sessionID := range f.paneSessionIDs {
		panes = append(panes, PaneLocation{PaneID: paneID, SessionID: sessionID, PanePID: f.activePanePIDLocked(paneID)})
	}
	sort.Slice(panes, func(i, j int) bool { return panes[i].PaneID < panes[j].PaneID })
	return panes, nil
}

// ListPanePlacements is the batched read of what ActivePanePID and
// PaneSessionName answer one pane at a time. It lists every pane the fake was
// told a session name, a session id or a pid for, with the values those two
// calls would return (a pane without a configured name has an empty one,
// which callers treat like PaneSessionName's error). It goes through the read
// hook as ReadListPanePlacements.
func (f *FakeExecutor) ListPanePlacements(ctx context.Context) (map[string]PanePlacement, error) {
	if err := f.beginRead(ctx, ReadListPanePlacements, ""); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if f.placementsErr != nil {
		return nil, f.placementsErr
	}
	known := make(map[string]bool)
	for _, m := range []map[string]string{f.paneSessions, f.paneSessionIDs, f.activePanePIDs, f.panePIDs} {
		for paneID := range m {
			known[paneID] = true
		}
	}
	out := make(map[string]PanePlacement, len(known))
	for paneID := range known {
		p := PanePlacement{PID: f.activePanePIDLocked(paneID), SessionName: f.paneSessions[paneID], SessionID: f.paneSessionIDs[paneID]}
		if f.ambiguousPanes[paneID] {
			p.SessionName, p.SessionID, p.Ambiguous = "", "", true
		}
		out[paneID] = p
	}
	return out, nil
}

// SetListPanePlacementsError makes ListPanePlacements fail with err (the
// batched read could not be completed); nil clears it.
func (f *FakeExecutor) SetListPanePlacementsError(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.placementsErr = err
}

// SetPaneAmbiguous makes ListPanePlacements report the pane Ambiguous (linked
// into sessions the listing cannot tell apart); PaneSessionName still answers
// with the configured name.
func (f *FakeExecutor) SetPaneAmbiguous(target string, ambiguous bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ambiguousPanes == nil {
		f.ambiguousPanes = make(map[string]bool)
	}
	f.ambiguousPanes[target] = ambiguous
}

// SetListAllPanesError makes ListAllPanes fail with err, the shape of a
// listing that could not be completed as a whole; nil clears it.
func (f *FakeExecutor) SetListAllPanesError(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listAllPanesErr = err
}

func (f *FakeExecutor) PanePID(target string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if pid, ok := f.panePIDs[target]; ok {
		return pid, nil
	}
	return "fake-pid", nil
}

func (f *FakeExecutor) SetActivePanePID(target, pid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activePanePIDs[target] = pid
}

func (f *FakeExecutor) ActivePanePID(target string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.activePanePIDLocked(target), nil
}

// ActivePanePIDCtx is ActivePanePID that gives up when ctx has ended.
func (f *FakeExecutor) ActivePanePIDCtx(ctx context.Context, target string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return f.ActivePanePID(target)
}

// activePanePIDLocked is ActivePanePID's lookup, shared with ListAllPanes so
// the two cannot drift. Caller holds f.mu.
func (f *FakeExecutor) activePanePIDLocked(target string) string {
	if pid, ok := f.activePanePIDs[target]; ok {
		return pid
	}
	// Fall through to panePIDs so tests that only set PanePID still work.
	if pid, ok := f.panePIDs[target]; ok {
		return pid
	}
	return "fake-active-pid"
}

func (f *FakeExecutor) PaneChildCommands(target string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cmds, ok := f.paneChildren[target]
	if !ok {
		return nil, nil // no children
	}
	return append([]string(nil), cmds...), nil
}

func (f *FakeExecutor) PaneDescendantCommands(target string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if cmds, ok := f.paneDescendants[target]; ok {
		return append([]string(nil), cmds...), nil
	}
	if cmds, ok := f.paneChildren[target]; ok {
		return append([]string(nil), cmds...), nil
	}
	return nil, nil
}

func (f *FakeExecutor) PaneCurrentCommand(target string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneCommandCalls[target]++
	cmd, ok := f.paneCommands[target]
	if !ok {
		return "", fmt.Errorf("no pane command for target %q", target)
	}
	return cmd, nil
}

func (f *FakeExecutor) SetPaneCwd(target, cwd string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneCwds[target] = cwd
}

func (f *FakeExecutor) PaneCurrentPath(target string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cwd, ok := f.paneCwds[target]
	if !ok {
		return "", fmt.Errorf("fake: no pane cwd set for %q", target)
	}
	return cwd, nil
}

// PaneCommandCallCount returns how many times PaneCurrentCommand was called for a target.
func (f *FakeExecutor) PaneCommandCallCount(target string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.paneCommandCalls[target]
}

func (f *FakeExecutor) CapturePaneContent(target string, lastN int) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	content, ok := f.paneContents[target]
	if !ok {
		return "", fmt.Errorf("no pane content for target %q", target)
	}
	return content, nil
}

// SetPaneContentByRange installs a per-line slice for the target. Both
// CapturePaneRange and CapturePaneTopLines read from this same source so
// tests can inject any window of lines and assert the slice they receive.
func (f *FakeExecutor) SetPaneContentByRange(target string, lines []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneContentByRange[target] = append([]string(nil), lines...)
}

func (f *FakeExecutor) CapturePaneRange(target string, start, endInclusive int) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	lines, ok := f.paneContentByRange[target]
	if !ok {
		return "", fmt.Errorf("no pane content by range for target %q", target)
	}
	if start < 0 {
		start = 0
	}
	if endInclusive >= len(lines) {
		endInclusive = len(lines) - 1
	}
	if start > endInclusive {
		return "", nil
	}
	var b strings.Builder
	for i := start; i <= endInclusive; i++ {
		b.WriteString(lines[i])
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func (f *FakeExecutor) CapturePaneTopLines(target string, n int) (string, error) {
	if n <= 0 {
		return "", nil
	}
	return f.CapturePaneRange(target, 0, n-1)
}

func (f *FakeExecutor) SetPaneSize(target string, cols, rows int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneSizes[target] = [2]int{cols, rows}
}

func (f *FakeExecutor) PaneSizeOf(target string) ([2]int, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	sz, ok := f.paneSizes[target]
	return sz, ok
}

func (f *FakeExecutor) PaneSize(target string) (int, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	sz, ok := f.paneSizes[target]
	if !ok {
		return 80, 24, nil // default
	}
	return sz[0], sz[1], nil
}

func (f *FakeExecutor) ResizeWindow(target string, cols, rows int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paneSizes[target] = [2]int{cols, rows}
	return nil
}

func (f *FakeExecutor) ResizeWindowAuto(target string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.autoResizeCalls = append(f.autoResizeCalls, target)
	return nil
}

func (f *FakeExecutor) AutoResizeCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.autoResizeCalls
}

// SetWindowSize programs what WindowSize returns (default 80x24).
func (f *FakeExecutor) SetWindowSize(cols, rows uint16) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.windowSizeSet, f.windowSizeCols, f.windowSizeRows = true, cols, rows
}

// SetWindowSizeErr makes WindowSize fail with err (nil clears it).
func (f *FakeExecutor) SetWindowSizeErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.windowSizeErr = err
}

// BlockWindowSize makes WindowSize block until its ctx is cancelled.
func (f *FakeExecutor) BlockWindowSize(block bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.windowSizeBlock = block
}

func (f *FakeExecutor) WindowSize(ctx context.Context, target string) (uint16, uint16, error) {
	f.mu.Lock()
	block, err := f.windowSizeBlock, f.windowSizeErr
	cols, rows := uint16(80), uint16(24)
	if f.windowSizeSet {
		cols, rows = f.windowSizeCols, f.windowSizeRows
	}
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return 0, 0, ctx.Err()
	}
	if err != nil {
		return 0, 0, err
	}
	return cols, rows, nil
}

// SetStatusRows programs what StatusRows returns (default 1, tmux's usual).
func (f *FakeExecutor) SetStatusRows(n uint16) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.statusRowsSet, f.statusRows = true, n
}

// StatusRows fails and blocks exactly like WindowSize, so one programmed fault
// covers both queries.
func (f *FakeExecutor) StatusRows(ctx context.Context, target string) (uint16, error) {
	f.mu.Lock()
	block, err := f.windowSizeBlock, f.windowSizeErr
	n := uint16(1)
	if f.statusRowsSet {
		n = f.statusRows
	}
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return 0, ctx.Err()
	}
	if err != nil {
		return 0, err
	}
	return n, nil
}

func (f *FakeExecutor) SetWindowOption(target, option, value string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setWindowOptionCalls = append(f.setWindowOptionCalls, SetWindowOptionCall{
		Target: target,
		Option: option,
		Value:  value,
	})
	f.windowOptions[option] = value
	return nil
}

func (f *FakeExecutor) SetWindowOptionGlobal(option, value string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setWindowOptionCalls = append(f.setWindowOptionCalls, SetWindowOptionCall{
		Option: option,
		Value:  value,
		Global: true,
	})
	f.windowOptions[option] = value
	return nil
}

func (f *FakeExecutor) SetWindowOptionValue(option, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.windowOptions[option] = value
}

func (f *FakeExecutor) ShowWindowOption(option string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.windowOptions[option], nil
}

// SetGlobalOptionValue seeds what ShowGlobalOption will answer.
func (f *FakeExecutor) SetGlobalOptionValue(option, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.globalOptions[option] = value
}

// SetGlobalOptionError makes ShowGlobalOption fail for one option — the shape
// of "no tmux server running", which the shell probe has to fall back from.
func (f *FakeExecutor) SetGlobalOptionError(option string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.globalOptionErrs[option] = err
}

// SetGlobalOptionDelay makes ShowGlobalOption take `d` to answer — a tmux
// server that has stopped responding. The wait is abandoned as soon as the
// caller's context is done, so what the delay actually measures is whether the
// caller passed a context with a deadline on it at all.
func (f *FakeExecutor) SetGlobalOptionDelay(option string, d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.globalOptionDelays[option] = d
}

func (f *FakeExecutor) ShowGlobalOption(ctx context.Context, option string) (string, error) {
	f.mu.Lock()
	f.showGlobalOptionCalls = append(f.showGlobalOptionCalls, option)
	err := f.globalOptionErrs[option]
	value := f.globalOptions[option]
	delay := f.globalOptionDelays[option]
	f.mu.Unlock()

	if delay > 0 {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	if err != nil {
		return "", err
	}
	return value, nil
}

// ShowGlobalOptionCalls returns the options asked for, in order.
func (f *FakeExecutor) ShowGlobalOptionCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.showGlobalOptionCalls...)
}

func (f *FakeExecutor) SetWindowOptionCalls() []SetWindowOptionCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.setWindowOptionCalls
}

// SetHookGlobal records every attempt (failed ones included) and returns the
// error injected by SetHookGlobalError. With a gate installed it first
// signals entered and waits for release, outside the lock, and records only
// once released — so the record order is the completion order.
func (f *FakeExecutor) SetHookGlobal(event, command string) error {
	f.mu.Lock()
	entered, release := f.hookSetEntered, f.hookSetRelease
	f.mu.Unlock()
	if release != nil {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hookSets = append(f.hookSets, event)
	f.hookCalls = append(f.hookCalls, "set "+event)
	return f.hookSetErr
}

func (f *FakeExecutor) RemoveHookGlobal(event string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hookCalls = append(f.hookCalls, "remove "+event)
	return nil
}

// SetHookGlobalGate makes every later SetHookGlobal signal entered (without
// blocking if nobody listens) and then block until release is closed — the
// seam for "Stop arrives while an install is in flight". nil release removes
// the gate.
func (f *FakeExecutor) SetHookGlobalGate(entered chan<- struct{}, release <-chan struct{}) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hookSetEntered, f.hookSetRelease = entered, release
}

// HookCalls returns a copy of every set/remove hook call, in completion order.
func (f *FakeExecutor) HookCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.hookCalls...)
}

// HookSets returns a copy of the events passed to SetHookGlobal so far.
func (f *FakeExecutor) HookSets() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.hookSets...)
}

// ResetHookSets forgets the recorded SetHookGlobal calls.
func (f *FakeExecutor) ResetHookSets() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hookSets = nil
	f.hookCalls = nil
}

// SetHookGlobalError makes every later SetHookGlobal return err (nil clears
// it) — the seam for "the server vanished between the probe and set-hook".
func (f *FakeExecutor) SetHookGlobalError(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hookSetErr = err
}

func (f *FakeExecutor) ShowHooksGlobal() (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.HooksOutput, nil
}

// SetAlive keeps its pre-#1474 meaning: true is a running server, false is
// no server (ServerAbsent). SetServerState reaches ServerBroken.
func (f *FakeExecutor) SetAlive(v bool) {
	if v {
		f.SetServerState(ServerUp)
	} else {
		f.SetServerState(ServerAbsent)
	}
}

func (f *FakeExecutor) SetServerState(s ServerState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.serverState = s
}

func (f *FakeExecutor) ServerState() ServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.serverState
}

func (f *FakeExecutor) TmuxAlive() bool {
	return f.ServerState() == ServerUp
}
