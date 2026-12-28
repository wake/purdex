package session

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/wake/purdex/internal/team"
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
