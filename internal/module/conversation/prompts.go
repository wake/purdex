package conversation

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/wake/purdex/internal/convfeed"
)

const (
	defaultPromptsLimit = 100
	maxPromptsLimit     = 200
	promptTextRunes     = 200
)

type promptJSON struct {
	ID        string `json:"id"`
	TurnIndex int    `json:"turn_index"`
	ItemIndex int    `json:"item_index"`
	At        int64  `json:"at"`
	Source    string `json:"source"`
	Text      string `json:"text"`
}

// handlePrompts answers GET /api/conversations/{provider}/{session_id}/prompts?cursor=&limit=: the person's own messages,
// newest first, in batches. Every validation happens before the cache is touched. Message text never goes into a log or an
// error.
func (m *Module) handlePrompts(w http.ResponseWriter, r *http.Request) {
	p, ok := m.provider(r.PathValue("provider"))
	if !ok {
		writeError(w, http.StatusNotFound, "provider_unsupported")
		return
	}
	sid := r.PathValue("session_id")
	if !sessionIDRe.MatchString(sid) {
		writeError(w, http.StatusBadRequest, "bad_session_id")
		return
	}
	limit, ok := intParam(w, r, "limit", "bad_limit", defaultPromptsLimit, 1, maxPromptsLimit)
	if !ok {
		return
	}
	var curEpoch string
	var curTurn, curPos int
	hasCursor := r.URL.Query().Has("cursor")
	if hasCursor {
		var err error
		if curEpoch, curTurn, curPos, err = parsePage(r.URL.Query().Get("cursor")); err != nil {
			writeError(w, http.StatusBadRequest, "bad_cursor")
			return
		}
	}

	entry, release, err := p.cache.Acquire(r.Context(), sid)
	if err != nil {
		if errors.Is(err, convfeed.ErrBusy) {
			writeError(w, http.StatusServiceUnavailable, "busy")
		}
		return // a cancelled request has nobody to answer
	}
	defer release()
	if err := entry.Exclusive(r.Context(), func() error { return m.refresh(r.Context(), p, entry, sid) }); err != nil {
		m.writeRefreshError(w, r, err)
		return
	}

	epoch, msgs := entry.Messages()
	if hasCursor && curEpoch != epoch {
		writeError(w, http.StatusConflict, "cursor_stale")
		return
	}
	out := struct {
		Prompts []promptJSON `json:"prompts"`
		Cursor  string       `json:"cursor,omitempty"`
	}{Prompts: []promptJSON{}}
	for i := len(msgs) - 1; i >= 0; i-- {
		x := msgs[i]
		if x.Agent || !convfeed.OwnPrompt(x.Source) || hasCursor && !older(x.Turn, x.Pos, curTurn, curPos) {
			continue
		}
		if len(out.Prompts) == limit { // one more exists: there is a next batch
			last := out.Prompts[limit-1]
			out.Cursor = encodePage(epoch, last.TurnIndex, last.ItemIndex)
			break
		}
		out.Prompts = append(out.Prompts, promptJSON{ID: x.ID, TurnIndex: x.Turn, ItemIndex: x.Pos, At: x.At, Source: string(x.Source), Text: firstRunes(x.Text, promptTextRunes)})
	}
	body, _ := json.Marshal(out)
	writeJSON(w, http.StatusOK, body)
}

// firstRunes is s cut to its first n runes (no ellipsis).
func firstRunes(s string, n int) string {
	for i := range s {
		if n == 0 {
			return s[:i]
		}
		n--
	}
	return s
}
