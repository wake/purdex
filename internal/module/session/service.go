package session

import (
	"context"
	"errors"
	"fmt"
	"github.com/wake/purdex/internal/execstat"
	"log"
	"net/http"
	"time"

	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/terminal"
	"github.com/wake/purdex/internal/tmux"
)

// --- SessionProvider implementation ---

// TmuxInstance re-reads the tmux server identity. Every payload that carries a
// generation samples it here rather than reusing a tick-scoped value, so a
// restart between ticks cannot be labelled with the previous generation.
// Returns "" when the probe fails; "" is a legitimate, transmitted value
// meaning "unknown" — never a match for another "".
func (m *SessionModule) TmuxInstance() string {
	return m.tmuxInstance(context.Background())
}

// TmuxInstanceContext is TmuxInstance bounded by ctx: a caller with a budget
// of its own (the peers inventory, #1293) probes under it instead of paying
// the probe's full cap. Returns "" when the probe fails or ctx ends first.
func (m *SessionModule) TmuxInstanceContext(ctx context.Context) string {
	return m.tmuxInstance(ctx)
}

// tmuxInstance is TmuxInstance bounded by ctx (the probe's own timeout still
// applies when ctx has a later deadline or none).
func (m *SessionModule) tmuxInstance(ctx context.Context) string {
	if m.tmuxInstanceFn == nil {
		return ""
	}
	return m.tmuxInstanceFn(ctx)
}

// ListSessions returns all live tmux sessions merged with cached meta, under a
// fresh listReadTimeout budget. Callers that hold a context or budget of
// their own use ListSessionsContext.
func (m *SessionModule) ListSessions() ([]SessionInfo, error) {
	return m.ListSessionsContext(context.Background())
}

// ListSessionsContext builds the session list under ONE deadline — ctx's,
// capped at listReadTimeout — covering the whole chain: tmux list-sessions,
// the tmux-instance probe, the meta-DB reads and every session's pane
// metadata (#1293 §3.2). When the deadline (or a cancellation) ends the read
// it returns an error wrapping ctx.Err() and no list — never a partial one.
func (m *SessionModule) ListSessionsContext(ctx context.Context) ([]SessionInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, m.readTimeout())
	defer cancel()
	list, err := m.listSessions(ctx)
	if err != nil {
		return nil, err
	}
	// The probe reports failure as "" rather than an error, and CleanOrphans
	// skips the DB for an empty list, so a deadline hit there could otherwise
	// go unnoticed and hand out a list stamped with an unknown generation.
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("session list: %w", err)
	}
	return list, nil
}

func (m *SessionModule) listSessions(ctx context.Context) ([]SessionInfo, error) {
	execstat.Event("session-list-build") // a build costs 1 tmux read when the executor can list the panes too, else 2 + N (probe dedupe plan D2, #3316)
	read, err := m.readSessions(ctx)
	if err != nil {
		return nil, err
	}
	sessions := read.sessions
	execstat.SetGauge("sessions", int64(len(sessions)))

	// Sampled once per list so every entry in one payload reports the same
	// generation, and sampled here rather than on the watcher tick so a
	// restart between two ticks is never labelled with the old generation.
	instance := read.instanceOf(ctx, m)

	// Build live ID set for orphan cleanup
	liveIDs := make([]string, len(sessions))
	for i, s := range sessions {
		liveIDs[i] = s.ID
	}
	if _, err := m.meta.CleanOrphansContext(ctx, liveIDs); err != nil {
		return nil, err
	}

	// Branches come from the cache only; the refresh runs in the background,
	// so no file access ever happens on this path.
	cwds := make([]string, 0, len(sessions))
	for _, s := range sessions {
		cwds = append(cwds, s.Cwd)
	}
	m.branches.refresh(cwds)

	result := make([]SessionInfo, 0, len(sessions))
	for i, s := range sessions {
		code, err := EncodeSessionID(s.ID)
		if err != nil {
			log.Printf("session: skipping tmux session with invalid id %q: %v", s.ID, err)
			continue
		}
		info := SessionInfo{
			Code:         code,
			TmuxID:       s.ID,
			Name:         s.Name,
			Exists:       true,
			Mode:         "terminal", // default
			Cwd:          s.Cwd,
			Control:      s.Control,
			TmuxInstance: instance,
			Branch:       m.branches.get(s.Cwd),
		}
		if err := read.applyPane(ctx, m, i, &info); err != nil {
			return nil, err
		}

		// Merge meta from DB (Cwd always comes from tmux — SOT)
		meta, err := m.meta.GetMetaContext(ctx, s.ID)
		if err != nil {
			return nil, err
		}
		if meta != nil {
			info.Mode = meta.Mode
		}

		result = append(result, info)
	}

	return result, nil
}

// GetSession returns a single session by its code, or nil if not found, under
// a fresh listReadTimeout budget. Callers that hold a request or operation
// context use GetSessionContext.
func (m *SessionModule) GetSession(code string) (*SessionInfo, error) {
	return m.GetSessionContext(context.Background(), code)
}

// GetSessionContext is GetSession bounded by ctx, capped at listReadTimeout
// (#1293): the tmux list, the instance probe, the pane metadata and the meta
// read all end when the caller's context does — an HTTP handler passes
// r.Context(), so a client that gives up ends a stuck read at once.
func (m *SessionModule) GetSessionContext(ctx context.Context, code string) (*SessionInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, m.readTimeout())
	defer cancel()
	return m.getSession(ctx, code)
}

// getSession is GetSessionContext under an already-capped ctx. A (nil, nil)
// answer is a reliable "not found" only when ctx was still live when the list
// came back and when the orphan meta row was dropped: once ctx has ended the
// answer is an error wrapping ctx.Err() (#1293) — a list read past its
// deadline is not evidence that a session is gone, and is not acted on.
func (m *SessionModule) getSession(ctx context.Context, code string) (*SessionInfo, error) {
	tmuxID, err := DecodeSessionID(code)
	if err != nil {
		return nil, nil // invalid code → not found
	}

	read, err := m.readSessions(ctx)
	if err != nil {
		return nil, err
	}
	sessions := read.sessions
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("session get: %w", err)
	}

	for i, s := range sessions {
		if s.ID == tmuxID {
			info := &SessionInfo{
				Code:         code,
				TmuxID:       s.ID,
				Name:         s.Name,
				Exists:       true,
				Mode:         "terminal",
				Cwd:          s.Cwd,
				Control:      s.Control,
				TmuxInstance: read.instanceOf(ctx, m),
				Branch:       m.branches.get(s.Cwd), // cache read only; the list refreshes it
			}
			if err := read.applyPane(ctx, m, i, info); err != nil {
				return nil, err
			}

			// Merge meta from DB (Cwd always comes from tmux — SOT)
			meta, err := m.meta.GetMetaContext(ctx, s.ID)
			if err != nil {
				return nil, err
			}
			if meta != nil {
				info.Mode = meta.Mode
			}

			if err := ctx.Err(); err != nil {
				return nil, fmt.Errorf("session get: %w", err)
			}
			return info, nil
		}
	}

	// Not found in tmux — clean up orphan meta
	if err := m.meta.DeleteMetaContext(ctx, tmuxID); err != nil {
		return nil, fmt.Errorf("session get: drop orphan meta: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("session get: %w", err)
	}
	return nil, nil
}

// sessionsRead is what one read of the tmux sessions gave: the sessions, the tmux server's instance, and — when the executor lists
// the panes in the same invocation — each session's active-pane fields (details[i] is sessions[i]).
type sessionsRead struct {
	sessions []tmux.TmuxSession
	instance string
	haveInst bool                 // instance is known; false = probe it when it is needed (the old way)
	details  []tmux.SessionDetail // nil when the sessions were read the old way
}

// instanceOf is the tmux server instance: the one the list came with, or — read the old way — a probe made now, when the caller needs
// it (a lookup that finds nothing, or runs out of time, never pays for it).
func (r *sessionsRead) instanceOf(ctx context.Context, m *SessionModule) string {
	if !r.haveInst {
		r.instance, r.haveInst = m.tmuxInstance(ctx), true
	}
	return r.instance
}

// readSessions reads the sessions. An executor that is a tmux.DetailLister reads the sessions, their active panes and the server
// instance in ONE list-sessions (#3316: a build was 2 + N forks); its answer is used only when it could be trusted. Otherwise —
// another kind of executor, or an answer that was not trustworthy (a locale that rewrote the separators) — the sessions are read as
// they always were: a list, then the instance, then a display-message per session. The instance is taken from the same answer as the
// list, so it is the generation of the very server that gave the list (a restart between two ticks is never labelled with the old
// one); with no session to carry it, or read the old way, it is probed when the caller needs it (instanceOf).
func (m *SessionModule) readSessions(ctx context.Context) (sessionsRead, error) {
	if dl, ok := m.tmux.(tmux.DetailLister); ok {
		details, trusted, err := dl.ListSessionsDetailed(ctx)
		if err != nil {
			return sessionsRead{}, err
		}
		if trusted {
			r := sessionsRead{details: details, sessions: make([]tmux.TmuxSession, len(details))}
			for i, d := range details {
				r.sessions[i] = d.TmuxSession
			}
			if len(details) > 0 {
				r.instance, r.haveInst = details[0].Instance, true
			}
			return r, nil
		}
	}
	sessions, err := m.tmux.ListSessions(ctx)
	if err != nil {
		return sessionsRead{}, err
	}
	return sessionsRead{sessions: sessions}, nil
}

// applyPane fills the active-pane fields of session i: from the answer that listed it, or with a read of its own when the sessions were
// read the old way.
func (r *sessionsRead) applyPane(ctx context.Context, m *SessionModule, i int, info *SessionInfo) error {
	if r.details == nil {
		return m.applyActivePaneMetadata(ctx, info)
	}
	p := r.details[i].Pane
	info.PaneTitle, info.WindowName, info.CurrentCommand = p.PaneTitle, p.WindowName, p.PaneCurrentCommand
	return nil
}

// applyActivePaneMetadata fills the pane fields from tmux. A metadata read
// that fails on its own leaves them empty (today's behaviour: the session is
// still listed), but one that failed because ctx ended aborts the caller's
// read with an error wrapping ctx.Err() (#1293 §3.2) — continuing would only
// read further sessions past the deadline.
func (m *SessionModule) applyActivePaneMetadata(ctx context.Context, info *SessionInfo) error {
	metadata, err := m.tmux.ActivePaneMetadata(ctx, info.Name)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			if errors.Is(err, ctxErr) {
				return fmt.Errorf("pane metadata for %q: %w", info.Name, err)
			}
			return fmt.Errorf("pane metadata for %q: %w (%v)", info.Name, ctxErr, err)
		}
		return nil
	}
	info.PaneTitle = metadata.PaneTitle
	info.WindowName = metadata.WindowName
	info.CurrentCommand = metadata.PaneCurrentCommand
	return nil
}

// UpdateMeta performs a partial meta update for the session identified by code.
func (m *SessionModule) UpdateMeta(code string, update MetaUpdate) error {
	tmuxID, err := DecodeSessionID(code)
	if err != nil {
		return err
	}

	storeUpdate := store.MetaUpdate{
		Mode: update.Mode,
		Cwd:  update.Cwd,
	}

	return m.meta.UpdateMeta(tmuxID, storeUpdate)
}

// HandleTerminalWS attaches a WebSocket connection to the tmux session PTY relay.
func (m *SessionModule) HandleTerminalWS(w http.ResponseWriter, r *http.Request, code string) {
	info, err := m.GetSessionContext(r.Context(), code)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if info == nil {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}

	// Snapshot sizing mode under read lock to avoid race with handlePutConfig
	// (config_handler.go writes Terminal.SizingMode under CfgMu.Lock).
	sizingMode := "auto"
	if m.core != nil && m.core.Cfg != nil {
		m.core.CfgMu.RLock()
		sizingMode = m.core.Cfg.Terminal.GetSizingMode()
		m.core.CfgMu.RUnlock()
	}

	// Build tmux attach-session command and args.
	target := info.Name
	mirror := isMirrorRequest(r)
	relay := newTerminalRelay(m.tmux, target, sizingMode, mirror)

	relay.HandleWebSocket(w, r)
}

// isMirrorRequest reports whether the WebSocket request asked for a mirror
// connection. Only the literal "1" counts.
func isMirrorRequest(r *http.Request) bool {
	return r.URL.Query().Get("mirror") == "1"
}

// newTerminalRelay builds the relay for a terminal connection. Only a mirror
// connection reports the window's actual size to the client.
func newTerminalRelay(ex tmux.Executor, target, sizingMode string, mirror bool) *terminal.Relay {
	args, onStart := terminalRelaySetup(ex, target, sizingMode, mirror)
	relay := terminal.NewRelay("tmux", args, "/")
	relay.OnStart = onStart
	if mirror {
		relay.WindowSize = func(ctx context.Context) (uint16, uint16, error) {
			return ex.WindowSize(ctx, target)
		}
		// With StatusRows the relay slaves the PTY to window + status rows,
		// so a lone mirror client can never resize the window.
		relay.StatusRows = func(ctx context.Context) (uint16, error) {
			return ex.StatusRows(ctx, target)
		}
	}
	return relay
}

// terminalRelaySetup returns the tmux attach args and the optional OnStart hook
// for a terminal connection. A mirror connection always ignores its own size
// and never touches the window (no resize, no window-size option), whatever
// the sizing mode is.
func terminalRelaySetup(ex tmux.Executor, target, sizingMode string, mirror bool) ([]string, func()) {
	args := buildTerminalRelayArgs(target, sizingMode, mirror)
	if mirror {
		return args, nil
	}
	switch sizingMode {
	case "terminal-first":
		// no OnStart — relay uses -f ignore-size, sizing handled by terminal
		return args, nil
	case "minimal-first":
		return args, windowSizingOnStart(ex, target, "smallest")
	default:
		if sizingMode != "auto" && sizingMode != "" {
			log.Printf("HandleTerminalWS: unknown sizing_mode %q, falling back to auto", sizingMode)
		}
		return args, windowSizingOnStart(ex, target, "latest")
	}
}

func windowSizingOnStart(ex tmux.Executor, target, windowSize string) func() {
	return func() {
		go func() {
			time.Sleep(1200 * time.Millisecond)
			if err := ex.ResizeWindowAuto(target); err != nil {
				log.Printf("HandleTerminalWS: ResizeWindowAuto(%s): %v", target, err)
			}
			if err := ex.SetWindowOption(target, "window-size", windowSize); err != nil {
				log.Printf("HandleTerminalWS: SetWindowOption(%s): %v", target, err)
			}
		}()
	}
}

// buildTerminalRelayArgs returns the tmux attach-session args for the given
// sizing mode. A mirror connection always adds -f ignore-size.
func buildTerminalRelayArgs(target, sizingMode string, mirror bool) []string {
	args := []string{"attach-session", "-t", target}
	if mirror || sizingMode == "terminal-first" {
		args = append(args, "-f", "ignore-size")
	}
	return args
}

// windowSizeForMode returns the window-size option value for the given sizing mode.
func windowSizeForMode(sizingMode string) string {
	switch sizingMode {
	case "minimal-first":
		return "smallest"
	default:
		return "latest"
	}
}
