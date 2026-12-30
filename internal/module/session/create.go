package session

// CreateSession is the create path of POST /api/sessions as a Go call
// (exec-to-terminal spec §4.1 step 6): the nex module makes a fresh tmux
// session for an execution it takes to a terminal, through the same name
// rule, cwd resolution and HasSession→NewSession→ListSessions→SetMeta
// critical section handleCreate runs. The typed error says which stage
// failed and — what the caller needs most — whether a tmux session was
// left behind (SessionAlive), so it can report or kill it.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"sync"

	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/store"
)

// CreateStage names the step of CreateSession that failed.
type CreateStage string

const (
	CreateStageInvalidName CreateStage = "invalid_name" // name fails ValidSessionName
	CreateStageInvalidCwd  CreateStage = "invalid_cwd"  // resolveCwd refused the directory
	CreateStageExists      CreateStage = "exists"       // HasSession(name) was already true
	// The caller's context ended — or the pre-create reads (has-session, the
	// generation probe) ran out of their listReadTimeout cap — before `tmux
	// new-session` ran (typically while waiting for another create to
	// finish). Nothing was created.
	CreateStageCancelled CreateStage = "cancelled"
	// tmux new-session failed; nothing exists. This includes a new-session
	// killed at its cap when a has-session afterwards confirmed the session
	// is not there.
	CreateStageNewSession CreateStage = "new_session"
	// tmux new-session was killed at its cap and the has-session asked
	// afterwards could not answer either: the server may or may not have made
	// the session. SessionAlive reports false: unknown is not announced as
	// existing (session_alive means the session is there); a caller that
	// refreshes its session list sees it if it really was made.
	CreateStageNewSessionUnconfirmed CreateStage = "new_session_unconfirmed"
	CreateStageList                  CreateStage = "list" // tmux list-sessions failed, or the new session was not in it
	// The tmux generation read after list-sessions differs from the one read
	// before new-session: the server the session was created on has been
	// replaced, and the session died with it. Nothing of ours exists.
	CreateStageGenerationChanged CreateStage = "generation_changed"
	CreateStageEncode            CreateStage = "encode" // the new session's id could not be encoded to a code
	CreateStageMeta              CreateStage = "meta"   // SetMeta failed
)

// Sentinels for errors.Is on a *CreateError; the stages after new_session
// have no sentinel because the caller acts on SessionAlive, not on which
// follow-up step failed.
var (
	ErrInvalidSessionName = errors.New("invalid session name: must match ^[a-zA-Z0-9_-]+$")
	ErrInvalidCwd         = errors.New("invalid cwd")
	ErrSessionExists      = errors.New("session already exists")
)

// CreateError is what CreateSession returns on every failure. Err is the
// underlying cause (the sentinel for the first three stages, the tmux /
// store / codec error for the rest) and is what Unwrap exposes.
type CreateError struct {
	Stage CreateStage
	Name  string
	Err   error
}

func (e *CreateError) Error() string {
	return "creating session " + e.Name + " (" + string(e.Stage) + "): " + e.Err.Error()
}

func (e *CreateError) Unwrap() error { return e.Err }

// Is matches the stage's sentinel, so errors.Is(err, ErrInvalidCwd) holds
// while Err keeps the underlying reason (the text the HTTP handler shows).
func (e *CreateError) Is(target error) bool {
	switch e.Stage {
	case CreateStageInvalidName:
		return target == ErrInvalidSessionName
	case CreateStageInvalidCwd:
		return target == ErrInvalidCwd
	case CreateStageExists:
		return target == ErrSessionExists
	}
	return false
}

// SessionAlive reports whether `tmux new-session` succeeded before the
// failure AND the session is still there: it exists but has no meta row
// and no code was returned. A caller that wanted an atomic create decides
// what to do with it. generation_changed is false: new-session succeeded,
// but on a server that has since been replaced. new_session_unconfirmed is
// false too: whether the session exists is unknown, and unknown is not
// announced as alive — the caller's refreshed session list shows it if it
// really exists.
func (e *CreateError) SessionAlive() bool {
	switch e.Stage {
	case CreateStageList, CreateStageEncode, CreateStageMeta:
		return true
	}
	return false
}

// ctxMutex is a mutex whose Lock can be abandoned when a context ends. The
// zero value is unlocked and ready to use.
type ctxMutex struct {
	once sync.Once
	ch   chan struct{}
}

func (l *ctxMutex) sem() chan struct{} {
	l.once.Do(func() { l.ch = make(chan struct{}, 1) })
	return l.ch
}

// LockContext takes the lock, or returns ctx.Err() if ctx ends first.
func (l *ctxMutex) LockContext(ctx context.Context) error {
	select {
	case l.sem() <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TryLock takes the lock if it is free and reports whether it did.
func (l *ctxMutex) TryLock() bool {
	select {
	case l.sem() <- struct{}{}:
		return true
	default:
		return false
	}
}

// Unlock releases the lock; unlocking an unlocked ctxMutex panics.
func (l *ctxMutex) Unlock() {
	select {
	case <-l.sem():
	default:
		panic("session: unlock of unlocked ctxMutex")
	}
}

// ValidSessionName reports whether name is one POST /api/sessions accepts.
func ValidSessionName(name string) bool {
	return name != "" && nameRegex.MatchString(name)
}

// SessionExists reports whether a tmux session of that name is live.
func (m *SessionModule) SessionExists(name string) bool {
	return m.tmux.HasSession(name)
}

// ValidateCwd reports whether cwd would be accepted by CreateSession: the
// same resolution (trim, `~`, absolute, exists, is a directory) that runs
// there, without creating anything. The error wraps ErrInvalidCwd.
func (m *SessionModule) ValidateCwd(cwd string) error {
	if _, err := resolveCwd(cwd, os.UserHomeDir); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidCwd, err)
	}
	return nil
}

// CreateSession validates name and cwd, then creates the tmux session in
// cwd and records its meta (mode `terminal`), returning the same
// SessionInfo POST /api/sessions answers with. On failure the error is a
// *CreateError; see SessionAlive for what may have been left behind.
//
// It runs under a fresh listReadTimeout budget; callers that hold a request
// or operation context use CreateSessionContext.
func (m *SessionModule) CreateSession(name, cwd string) (*SessionInfo, error) {
	return m.CreateSessionContext(context.Background(), name, cwd)
}

// SessionTag is a session user option the create itself sets, in the same
// tmux invocation as new-session, so the session carries it from birth: a
// caller that must later prove a session is the one it created (the team
// spawn's ownership token, lead-team P4-5 review H3) reads it back with
// tmux.Executor.PaneIdentity.
type SessionTag struct{ Option, Value string }

// CreateSessionTagged is CreateSession with tag set at birth.
func (m *SessionModule) CreateSessionTagged(name, cwd string, tag SessionTag) (*SessionInfo, error) {
	return m.createSession(context.Background(), name, cwd, &tag, nil, false)
}

// dropHalfCreate cleans up after a tagged create whose one invocation failed
// (P4-5 critic and re-review): new-session may have made the session before
// its set-option failed, leaving a session no caller owns or will ever
// adopt. new-session printed the id and the generation of the session it
// made, also then (measured, tmux 3.6a); that session alone is killed, by
// that id under that generation. Nothing is looked up by name: a session of
// that name another process made is never touched. No id printed (new-session
// made nothing) means nothing to remove. The create's error stands either way.
func (m *SessionModule) dropHalfCreate(name, sessionID, instance string) {
	if sessionID == "" {
		return
	}
	if killed, err := m.tmux.KillSessionIfInstance(sessionID, instance); err != nil || !killed {
		log.Printf("session: tagged create %q failed half way; its session %s was not removed: %v", name, sessionID, err)
	}
}

// CreateSessionContext is createSession without a tag.
func (m *SessionModule) CreateSessionContext(ctx context.Context, name, cwd string) (*SessionInfo, error) {
	return m.createSession(ctx, name, cwd, nil, nil, false)
}

// CreateSessionEnv is CreateSession with env (K=V entries) instead of the selected accounts' (the login session's own).
func (m *SessionModule) CreateSessionEnv(name, cwd string, env []string) (*SessionInfo, error) {
	return m.createSession(context.Background(), name, cwd, nil, env, true)
}

// accountEnv is what the selected accounts add to a new session; no accounts service means none.
func (m *SessionModule) accountEnv() []string {
	if m.core == nil {
		return nil
	}
	if svc, ok := m.core.Registry.Get(accounts.EnvKey); ok {
		if src, ok := svc.(accounts.EnvSource); ok {
			return src.SessionEnv()
		}
	}
	return nil
}

// createSession is CreateSession whose caller context governs only
// the part before `tmux new-session` (#1293): a caller that gives up while
// waiting for createMu, during the has-session check or the generation
// probe — or at any point before new-session runs — gets
// CreateStageCancelled and nothing is created. Those pre-create reads are
// also capped at listReadTimeout, so a hung tmux cannot hold createMu for a
// caller with no deadline of its own.
//
// new-session itself is never bound to the caller: killing the tmux client
// when the request goes away says nothing about the server, which may have
// made the session anyway — a create that reports "nothing" for a session
// that exists. It runs on its own listReadTimeout cap; when that cap kills
// it, a has-session decides between "not created" (CreateStageNewSession),
// "created" (the create is finished as usual) and "unknown"
// (CreateStageNewSessionUnconfirmed).
//
// Once the session exists the rest (list-sessions, generation check, meta
// write) runs to completion under ONE further context, detached from the
// caller's cancellation but capped at listReadTimeout: abandoning it would
// leave a tmux session without a meta row, and a hung tmux still cannot hold
// createMu forever. A tag is set by new-session's own invocation.
func (m *SessionModule) createSession(ctx context.Context, name, cwd string, tag *SessionTag, env []string, override bool) (*SessionInfo, error) {
	fail := func(stage CreateStage, err error) (*SessionInfo, error) {
		return nil, &CreateError{Stage: stage, Name: name, Err: err}
	}

	if !ValidSessionName(name) {
		return fail(CreateStageInvalidName, ErrInvalidSessionName)
	}

	// tmux neither expands ~ nor fails on an unusable -c: it silently starts
	// the session in $HOME. Resolve here so the pane really lands where the
	// caller asked, and so the recorded cwd matches the pane's directory.
	resolved, err := resolveCwd(cwd, os.UserHomeDir)
	if err != nil {
		return fail(CreateStageInvalidCwd, err)
	}
	cwd = resolved

	// Serialize the HasSession→NewSession→SetMeta critical section so two
	// concurrent creates with the same name can't both slip past the
	// duplicate check. Input validation stays outside the lock.
	//
	// startRecovery is set by a create that found the watcher down. The
	// recovery is started by this defer, registered before the Unlock one
	// so it runs after createMu is released, and not awaited: its hook
	// subprocesses have no deadline and must never hold up later creates
	// (#1108, #1474 spec D4, PR review A1/A2).
	startRecovery := false
	defer func() {
		if startRecovery {
			go m.markServerUp()
		}
	}()
	if err := m.createMu.LockContext(ctx); err != nil {
		return fail(CreateStageCancelled, err)
	}
	defer m.createMu.Unlock()
	// Both select arms can be ready at once; a caller already gone when the
	// lock came free must still not create.
	if err := ctx.Err(); err != nil {
		return fail(CreateStageCancelled, err)
	}

	// The reads before new-session follow the caller, capped like every
	// session read: createMu is held from here on.
	preCtx, cancelPre := context.WithTimeout(ctx, m.readTimeout())
	defer cancelPre()

	exists, err := m.tmux.HasSessionContext(preCtx, name)
	if err != nil {
		return fail(CreateStageCancelled, err)
	}
	if exists {
		return fail(CreateStageExists, ErrSessionExists)
	}

	// The generation is sampled on both sides of new-session + list-sessions
	// and must agree: the caller gets a session id and the generation it is
	// valid in, and a server that restarted in between would hand it an id
	// minted by the old server with a stamp read from the new one — a pair
	// that names a stranger's session on the new server. An empty sample
	// before the create is "no server running": new-session starts one, and
	// the sample read after it is that server's, which is the one the
	// session lives on.
	before := m.TmuxInstanceContext(preCtx)

	// The last point a caller that has gone away can still leave nothing
	// behind. The probe reports a ctx that ended as "", not as an error, so
	// this is also what keeps a timed-out probe from passing as "no server".
	if err := preCtx.Err(); err != nil {
		return fail(CreateStageCancelled, err)
	}

	if !override { // read under createMu, next to new-session: a create that waited for the lock gets the selection of now
		env = m.accountEnv()
	}
	// new-session runs on its own cap, never the caller's (see
	// createSession).
	newCtx, cancelNew := context.WithTimeout(context.Background(), m.readTimeout())
	var newErr error
	var madeID, madeInstance string // what a tagged new-session printed
	if tag != nil {
		madeID, madeInstance, newErr = m.tmux.NewSessionTaggedContext(newCtx, name, cwd, tag.Option, tag.Value, env...)
	} else {
		newErr = m.tmux.NewSessionContext(newCtx, name, cwd, env...)
	}
	cancelNew()

	// From here on the session exists (or may): finish the create regardless
	// of the caller (see createSession), under one bounded context
	// (#1293) — a hung tmux must not hold the create critical section
	// (createMu) forever.
	postCtx, cancel := context.WithTimeout(context.Background(), m.readTimeout())
	defer cancel()

	if newErr != nil {
		if !errors.Is(newErr, context.DeadlineExceeded) {
			m.dropHalfCreate(name, madeID, madeInstance)
			return fail(CreateStageNewSession, newErr)
		}
		// Killed at the cap: the client is gone, but the server may have
		// made the session. Ask before reporting either way.
		created, err := m.tmux.HasSessionContext(postCtx, name)
		switch {
		case err != nil:
			return fail(CreateStageNewSessionUnconfirmed, fmt.Errorf("%w; has-session afterwards: %v", newErr, err))
		case !created:
			return fail(CreateStageNewSession, newErr)
		}
		log.Printf("session: tmux new-session %q timed out but the session exists; finishing the create", name)
	}

	m.kickCtl() // the server may have just been started by this create

	// Find the newly created session to get its tmux ID.
	sessions, err := m.tmux.ListSessions(postCtx)
	if err != nil {
		return fail(CreateStageList, err)
	}

	// Same deadline as the list: the chain has one budget, not one per step.
	after := m.TmuxInstanceContext(postCtx)
	// The probe reports a ctx that ended as "", which would read as a
	// generation change below; it is a failed follow-up read instead, with
	// the session still alive.
	if err := postCtx.Err(); err != nil {
		return fail(CreateStageList, fmt.Errorf("tmux instance probe after create: %w", err))
	}
	if before != "" && after != before {
		return fail(CreateStageGenerationChanged, fmt.Errorf("tmux server restarted during create (generation %s → %s)", before, after))
	}
	// The stamp is the pre-create sample; only when there was no server to
	// sample is it the one new-session started.
	instance := before
	if before == "" {
		instance = after
	}

	for _, s := range sessions {
		if s.Name != name {
			continue
		}
		code, err := EncodeSessionID(s.ID)
		if err != nil {
			return fail(CreateStageEncode, err)
		}

		// `s.Cwd` is tmux's own `#{session_path}` — the directory the
		// session is actually in — so it, not the request, is what gets
		// recorded. resolveCwd stat'd the directory a moment ago, but tmux
		// ran after that: if it vanished in between, tmux silently started
		// the session in $HOME, and recording the request would have the
		// daemon report a directory the session is not in. This also puts
		// create on the same footing as list/get, which already source Cwd
		// from tmux.
		//
		// A mismatch is logged, not fatal. Killing the session on mismatch
		// was considered and rejected: `session_path` comes from getcwd(),
		// which canonicalises symlinks and filesystem case (/tmp →
		// /private/tmp on macOS), so a string comparison produces false
		// mismatches — and killing a live session on a false positive is
		// far worse than the rare race it would guard.
		//
		// That same canonicalisation is why the warning is gated on
		// sameDirectory (os.SameFile) rather than on the string compare
		// alone: every create through a symlinked path or a /tmp request
		// comes back spelled differently while being the very same
		// directory, and warning on those would bury the one case the
		// warning is for — the requested directory vanished and tmux
		// silently fell back to $HOME.
		if s.Cwd != cwd && !sameDirectory(s.Cwd, cwd) {
			log.Printf("session: tmux did not honour the requested directory for %q: requested %q, session is in %q", name, cwd, s.Cwd)
		}

		if err := m.meta.SetMeta(s.ID, store.SessionMeta{
			TmuxID: s.ID,
			Mode:   "terminal",
			Cwd:    s.Cwd,
		}); err != nil {
			return fail(CreateStageMeta, err)
		}

		m.invalidateNameCache()
		m.invalidateListCache()

		// A create on a host with no server just started one. Recover now
		// (hooks, wait-for, sessions push) rather than on the next 5 s
		// tick (#1108, #1474 spec D4) — started once createMu is released
		// (see startRecovery). A tick that probed "down" before this and
		// writes after it can flip the watcher back; the next tick then
		// recovers again, and the reported value never moves.
		startRecovery = !m.wstate.getTmuxAlive()

		return &SessionInfo{
			Code:   code,
			TmuxID: s.ID,
			Name:   s.Name,
			Exists: true,
			Mode:   "terminal",
			Cwd:    s.Cwd,
			// A fresh session never carries the owner marker; copied so every SessionInfo agrees with the list.
			Control: s.Control,
			// Built by hand rather than via ListSessions, so it needs its
			// own stamp. The rebuild engine re-points a pane using the
			// generation carried here (spec §4.8 step 4); leaving it empty
			// would give the rebuilt pane an unknown generation until the
			// next sessions broadcast. The value is the pre-create sample
			// (checked equal to the post-list one above), not a fresh read.
			TmuxInstance: instance,
		}, nil
	}

	return fail(CreateStageList, errors.New("session created but not found"))
}

// LockCreates holds off every create until unlock is called: the accounts module reads which sessions use an account directory
// and removes it without a create slipping in between (spec §6.2).
func (m *SessionModule) LockCreates(ctx context.Context) (unlock func(), err error) {
	if err := m.createMu.LockContext(ctx); err != nil {
		return nil, err
	}
	return m.createMu.Unlock, nil
}
