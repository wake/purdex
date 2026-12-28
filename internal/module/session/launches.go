package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// POST /api/sessions/launches (spec 2026-12-28-aigora-connector-contract §2): an external connector opens a terminal session
// under an idempotent id and gets the conversation's session id back.

type launchesRequest struct {
	ID        string `json:"id"`
	Cwd       string `json:"cwd"`
	Kind      string `json:"kind"`
	SessionID string `json:"session_id"`
	Model     string `json:"model"`
	Effort    string `json:"effort"`
	Title     string `json:"title"`
}

// launchLineFor is the one line the daemon types. Every caller-given value is checked here before it reaches the string, so a
// value that did not pass never appears in it. resumeTemplate is the host's cc `exact` template ("" = none).
func launchLineFor(kind, sessionID, model, effort, resumeTemplate string) (string, error) {
	if model != "" && !team.ValidModel(model) {
		return "", fmt.Errorf("launch: invalid model")
	}
	if effort != "" && !team.ValidEffort(effort) {
		return "", fmt.Errorf("launch: invalid effort")
	}
	var line string
	switch kind {
	case "fresh":
		line = defaultFreshLine
	case "continue":
		line = defaultFreshLine + " --continue"
	case "resume":
		if !resumeIDPattern.MatchString(sessionID) {
			return "", fmt.Errorf("launch: invalid session_id")
		}
		switch {
		case resumeTemplate == "":
			line = defaultFreshLine + " --resume " + shellQuote(sessionID)
		case !strings.Contains(resumeTemplate, "{id}"): // it would start a conversation nobody asked for
			return "", fmt.Errorf("launch: the host's resume template has no {id}")
		default:
			line = strings.TrimSpace(strings.ReplaceAll(resumeTemplate, "{id}", sessionID))
		}
	default:
		return "", fmt.Errorf("launch: invalid kind")
	}
	if model != "" {
		line += " --model " + shellQuote(model)
	}
	if effort != "" {
		line += " --effort " + shellQuote(effort)
	}
	return line, nil
}

// launchParamsHash tells a resend of the same request from a different one under the same id (the id itself is not in it).
func launchParamsHash(r launchesRequest) string {
	h := sha256.New()
	for _, f := range []string{r.Cwd, r.Kind, r.SessionID, r.Model, r.Effort, r.Title} {
		fmt.Fprintf(h, "%d:%s;", len(f), f)
	}
	return hex.EncodeToString(h.Sum(nil))
}

const launchTagOption = "@pdx_launch"

// LaunchTitleSetter sets a conversation's title (*store.PeerLabelStore).
type LaunchTitleSetter interface {
	Claim(sessionID, label string, now time.Time) (store.PeerLabel, error)
	ClaimIfAbsent(sessionID, label string, now time.Time) (store.PeerLabel, bool, error)
}

func (m *SessionModule) SetLaunchTitles(t LaunchTitleSetter) { m.launchTitles = t }

const (
	launchesMaxBody     = 16 << 10
	defaultLaunchPoll   = 250 * time.Millisecond
	defaultLaunchWait   = 60 * time.Second
	launchesErrBadReq   = "bad_request"
	launchesErrConflict = "id_conflict"
	launchesErrCanceled = "canceled"
)

// writeLaunchesErr answers {"error": <stable code>} plus the tmux code and/or the session name when there is one (the caller
// can find the session by them). Nothing of what the caller sent is echoed back.
func writeLaunchesErr(w http.ResponseWriter, status int, errCode, code, sessionName string) {
	body := map[string]string{"error": errCode}
	if code != "" {
		body["code"] = code
	}
	if sessionName != "" {
		body["session"] = sessionName
	}
	writeLaunchJSON(w, status, body)
}

func (m *SessionModule) launchTimings() (poll, wait time.Duration) {
	poll, wait = m.launchPoll, m.launchWait
	if poll <= 0 {
		poll = defaultLaunchPoll
	}
	if wait <= 0 {
		wait = defaultLaunchWait
	}
	return poll, wait
}

func (m *SessionModule) validateLaunches(req launchesRequest) error {
	if _, err := team.LaunchTmuxName(req.ID); err != nil {
		return errors.New("id")
	}
	if !filepath.IsAbs(req.Cwd) || m.ValidateCwd(req.Cwd) != nil {
		return errors.New("cwd")
	}
	switch req.Kind {
	case "fresh", "continue":
		if req.SessionID != "" {
			return errors.New("session_id")
		}
	case "resume":
		if !resumeIDPattern.MatchString(req.SessionID) {
			return errors.New("session_id")
		}
	default:
		return errors.New("kind")
	}
	if req.Model != "" && !team.ValidModel(req.Model) {
		return errors.New("model")
	}
	if req.Effort != "" && !team.ValidEffort(req.Effort) {
		return errors.New("effort")
	}
	if req.Title != "" && ipeers.ValidateTitle(req.Title) != nil {
		return errors.New("title")
	}
	return nil
}

// handleLaunches serves POST /api/sessions/launches (spec 2026-12-28-aigora-connector-contract §2).
func (m *SessionModule) handleLaunches(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, launchesMaxBody)
	var req launchesRequest
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(&req); err != nil || dec.Decode(&struct{}{}) != io.EOF { // one JSON value, and nothing after it
		writeLaunchesErr(w, http.StatusBadRequest, launchesErrBadReq, "", "")
		return
	}
	if err := m.validateLaunches(req); err != nil {
		writeLaunchJSON(w, http.StatusBadRequest, map[string]string{"error": launchesErrBadReq, "field": err.Error()})
		return
	}
	name, _ := team.LaunchTmuxName(req.ID) // validated above
	id := strings.ToLower(req.ID)
	ctx := r.Context()
	unlock, ok := m.launchLocks.lock(ctx, id)
	if !ok { // the client left while an earlier request of this id was still at work
		writeLaunchesErr(w, http.StatusInternalServerError, launchesErrCanceled, "", "")
		return
	}
	defer unlock()

	hash := launchParamsHash(req)
	ident, replayed, ok := m.launchSession(ctx, w, name, id, hash, req)
	if !ok {
		return
	}
	code, err := EncodeSessionID(ident.SessionID)
	if err != nil {
		log.Printf("[session] launches %s: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "internal", "", name)
		return
	}
	facts, err := m.launchFacts()
	if err != nil {
		log.Printf("[session] launches %s: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "internal", code, name)
		return
	}

	sid, found, err := facts.RootSession(ctx, code)
	if err != nil {
		log.Printf("[session] launches %s: root session: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "internal", code, name)
		return
	}
	if !found {
		if !m.launchType(w, facts, req, ident, code, name) {
			return
		}
		if sid, found, err = m.launchWaitRoot(ctx, facts, code, name); !found {
			switch { // the session stays in all three
			case ctx.Err() != nil: // the request ended (the client is gone)
				writeLaunchesErr(w, http.StatusInternalServerError, launchesErrCanceled, code, name)
			case err != nil: // the wait ended on an ask that failed: unknown, which is not "it did not start"
				writeLaunchesErr(w, http.StatusInternalServerError, "internal", code, name)
			default:
				writeLaunchesErr(w, http.StatusGatewayTimeout, "start_timeout", code, name)
			}
			return
		}
	}

	if req.Title != "" && m.launchTitles != nil {
		var err error
		if replayed { // a resend must not undo a rename; it only fills in a name the first request never got to set
			_, _, err = m.launchTitles.ClaimIfAbsent(sid, req.Title, time.Now())
		} else {
			_, err = m.launchTitles.Claim(sid, req.Title, time.Now())
		}
		if err != nil {
			log.Printf("[session] launches %s: title not set: %v", name, err)
		}
	}
	writeLaunchJSON(w, http.StatusOK, map[string]any{"code": code, "tmux_instance": ident.Instance, "session_id": sid, "replayed": replayed})
}

// launchSession finds or creates the id's tmux session (spec §2 step 2). ok=false: the answer is written.
func (m *SessionModule) launchSession(ctx context.Context, w http.ResponseWriter, name, id, hash string, req launchesRequest) (ident tmux.PaneIdentity, replayed, ok bool) {
	target := "=" + name + ":"
	ident, err := m.tmux.PaneIdentity(ctx, target, launchTagOption)
	switch {
	case err == nil:
		tagID, tagHash, _ := strings.Cut(ident.Tag, ":")
		switch {
		case tagID != id:
			writeLaunchesErr(w, http.StatusInternalServerError, "name_taken", "", name)
			return ident, false, false
		case tagHash != hash:
			writeLaunchesErr(w, http.StatusConflict, launchesErrConflict, "", "")
			return ident, false, false
		}
		// This id's session. Its data row may be missing (a daemon that died half way through the create): that row only
		// carries the mode, a session without one lists like any tmux session, so it is kept as it is. It is never removed
		// here: by now someone may be working in it.
		return ident, true, true
	case !errors.Is(err, tmux.ErrNoSession):
		log.Printf("[session] launches %s: identity: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "internal", "", name)
		return ident, false, false
	}

	info, err := m.CreateSessionTagged(name, req.Cwd, SessionTag{Option: launchTagOption, Value: id + ":" + hash})
	if err != nil {
		log.Printf("[session] launches %s: create: %v", name, err)
		if errors.Is(err, ErrSessionExists) {
			writeLaunchesErr(w, http.StatusInternalServerError, "name_taken", "", name)
			return ident, false, false
		}
		// the create may have stopped after its new-session: what it left, if it is this id's, goes
		if left, ierr := m.tmux.PaneIdentity(ctx, target, launchTagOption); ierr == nil && strings.HasPrefix(left.Tag, id+":") {
			if !m.launchRemove(w, left, name) {
				return ident, false, false
			}
		}
		writeLaunchesErr(w, http.StatusInternalServerError, "create_failed", "", "")
		return ident, false, false
	}
	return tmux.PaneIdentity{Instance: info.TmuxInstance, SessionID: info.TmuxID}, false, true
}

// launchRemove kills the id's session by id and generation. false: it stayed, and the 500 naming it is written.
func (m *SessionModule) launchRemove(w http.ResponseWriter, ident tmux.PaneIdentity, name string) bool {
	killed, err := m.tmux.KillSessionIfInstance(ident.SessionID, ident.Instance)
	if err != nil || !killed {
		log.Printf("[session] launches %s: could not remove it (killed=%v): %v", name, killed, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "cleanup_failed", "", name)
		return false
	}
	m.invalidateNameCache()
	m.invalidateListCache()
	return true
}

// launchType types the launch line when nothing forbids it (spec §2 "什麼時候打字": no agent, a claim free, the pane at a
// shell). false: the answer is written. true: typed, or a claim held by an earlier launch means it is still starting.
func (m *SessionModule) launchType(w http.ResponseWriter, facts LaunchAgentFacts, req launchesRequest, ident tmux.PaneIdentity, code, name string) bool {
	key := launchClaimKey(code, ident.Instance)
	nonce, ok := m.claims.take(key)
	if !ok {
		return true
	}
	// The host's template as the launcher reads it: a failed read is not "no template", and an emptied one is the owner's
	// (resumeFor does not backfill it either).
	pair, have, err := m.resumeTemplate("cc")
	if err == nil && have && req.Kind == "resume" && strings.TrimSpace(pair.Exact) == "" {
		err = errors.New("launch: empty resume command")
	}
	var line string
	if err == nil {
		line, err = launchLineFor(req.Kind, req.SessionID, req.Model, req.Effort, pair.Exact)
	}
	if err != nil {
		m.claims.release(key, nonce)
		log.Printf("[session] launches %s: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "internal", code, name)
		return false
	}
	switch err := m.tmux.SendKeysIfInstanceAndShell(ident.SessionID, ident.Instance, line, tmux.KeyEnter); {
	case err == nil:
		return true // the claim stays until the root SessionStart or its TTL
	case errors.Is(err, tmux.ErrPaneBusy):
		m.claims.release(key, nonce)
		writeLaunchesErr(w, http.StatusConflict, launchBusy, code, "")
	default:
		m.claims.release(key, nonce)
		log.Printf("[session] launches %s: send: %v", name, err)
		writeLaunchesErr(w, http.StatusInternalServerError, "send_failed", code, "")
	}
	return false
}

// launchWaitRoot polls for the conversation until the limit, or until the request is gone. An ask that fails is asked again;
// err is the last ask's, so a wait that ends on one reports it.
func (m *SessionModule) launchWaitRoot(ctx context.Context, facts LaunchAgentFacts, code, name string) (sid string, found bool, err error) {
	poll, wait := m.launchTimings()
	deadline := time.NewTimer(wait)
	defer deadline.Stop()
	tick := time.NewTicker(poll)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", false, err
		case <-deadline.C:
			return "", false, err
		case <-tick.C:
			if sid, found, err = facts.RootSession(ctx, code); err != nil {
				log.Printf("[session] launches %s: root session: %v", name, err)
			} else if found {
				return sid, true, nil
			}
		}
	}
}
