package conversation

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/convmodel"
)

const (
	defaultSearchLimit = 30
	maxSearchLimit     = 100
	maxQueryRunes      = 256
	snippetBefore      = 40
	snippetAfter       = 100
)

type searchHitJSON struct {
	ItemID    string           `json:"item_id"`
	TurnIndex int              `json:"turn_index"`
	ItemIndex int              `json:"item_index"`
	At        int64            `json:"at"`
	Kind      string           `json:"kind"` // "user" or "agent"
	Source    convmodel.Source `json:"source,omitempty"`
	From      *convmodel.From  `json:"from,omitempty"`
	Snippet   string           `json:"snippet"`
}

// validQuery trims q and checks its length: at least 1 rune when it holds a CJK character, else 2 (the rule of
// spa/src/lib/nex/transcript-search.ts). code is "" when q may be searched, else the error code.
func validQuery(q string) (trimmed, code string) {
	// Cut what the JavaScript trim() of spa/src/lib/nex/transcript-search.ts cuts: U+FEFF too, but not U+0085.
	q = strings.TrimFunc(q, func(r rune) bool { return r == '\uFEFF' || unicode.IsSpace(r) && r != '\u0085' })
	minRunes := 2
	// ー and ｰ are Script=Common, so they are named on their own.
	if strings.IndexFunc(q, func(r rune) bool {
		return r == 'ー' || r == 'ｰ' || unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Bopomofo)
	}) >= 0 {
		minRunes = 1
	}
	switch n := utf8.RuneCountInString(q); {
	case n < minRunes:
		return q, "query_too_short"
	case n > maxQueryRunes:
		return q, "query_too_long"
	}
	return q, ""
}

// matcher finds q literally, ignoring case (Unicode simple folding).
func matcher(q string) *regexp.Regexp { return regexp.MustCompile("(?i)" + regexp.QuoteMeta(q)) }

// snippet is the match text[start:end] with up to snippetBefore runes before and snippetAfter after it, whitespace runs
// collapsed to one space, with … where text was cut.
func snippet(text string, start, end int) string {
	from, to := start, end
	for n := 0; n < snippetBefore && from > 0; n++ {
		_, size := utf8.DecodeLastRuneInString(text[:from])
		from -= size
	}
	for n := 0; n < snippetAfter && to < len(text); n++ {
		_, size := utf8.DecodeRuneInString(text[to:])
		to += size
	}
	s := strings.Join(strings.Fields(text[from:to]), " ")
	if from > 0 {
		s = "…" + s
	}
	if to < len(text) {
		s += "…"
	}
	return s
}

// handleSearch answers POST /api/conversations/{provider}/{session_id}/search {q, cursor?, limit?}: the user messages and
// agent replies that hold q, newest first, one result per message, in batches. A batch ends at limit results or after
// searchBatchBudget, then carries a cursor. Every validation happens before the cache is touched. The query and message
// text never go into a log or an error.
func (m *Module) handleSearch(w http.ResponseWriter, r *http.Request) {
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
	var req *struct { // a pointer: a body of `null` leaves it nil
		Q      string  `json:"q"`
		Cursor *string `json:"cursor"`
		Limit  *int    `json:"limit"`
	}
	if !decodeBody(w, r, &req) {
		return
	}
	if req == nil {
		writeError(w, http.StatusBadRequest, "bad_json")
		return
	}
	q, code := validQuery(req.Q)
	if code != "" {
		writeError(w, http.StatusBadRequest, code)
		return
	}
	limit := defaultSearchLimit
	if req.Limit != nil {
		limit = *req.Limit
	}
	if limit < 1 || limit > maxSearchLimit {
		writeError(w, http.StatusBadRequest, "bad_limit")
		return
	}
	var curEpoch string
	var curTurn, curPos int
	if req.Cursor != nil {
		var err error
		if curEpoch, curTurn, curPos, err = parsePage(*req.Cursor); err != nil {
			writeError(w, http.StatusBadRequest, "bad_cursor")
			return
		}
	}

	select {
	case m.searchSem <- struct{}{}:
		defer func() { <-m.searchSem }()
	default:
		writeError(w, http.StatusServiceUnavailable, "busy")
		return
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
	if req.Cursor != nil && curEpoch != epoch {
		writeError(w, http.StatusConflict, "cursor_stale")
		return
	}
	out := struct {
		Results []searchHitJSON `json:"results"`
		Cursor  string          `json:"cursor,omitempty"`
	}{Results: []searchHitJSON{}}
	re := matcher(q)
	deadline := m.now().Add(searchBatchBudget)
	start := len(msgs) - 1
	if req.Cursor != nil {
		// Messages are strictly ascending by (turn, position): turns and their items are only ever appended.
		start = sort.Search(len(msgs), func(i int) bool { return !older(msgs[i].Turn, msgs[i].Pos, curTurn, curPos) }) - 1
	}
	for i := start; i >= 0; i-- {
		x := msgs[i]
		if r.Context().Err() != nil { // the client went away (it typed on): nobody to answer
			return
		}
		if loc := re.FindStringIndex(x.Text); loc != nil {
			hit := searchHitJSON{ItemID: x.ID, TurnIndex: x.Turn, ItemIndex: x.Pos, At: x.At, Kind: "agent", Snippet: snippet(x.Text, loc[0], loc[1])}
			if !x.Agent {
				hit.Kind, hit.Source = "user", x.Source
				if x.From != (convmodel.From{}) {
					hit.From = &x.From
				}
			}
			out.Results = append(out.Results, hit)
		}
		// Checked after the message, so every batch moves on by at least one.
		if i > 0 && (len(out.Results) == limit || m.now().After(deadline)) {
			out.Cursor = encodePage(epoch, x.Turn, x.Pos)
			break
		}
	}
	if r.Context().Err() != nil { // it may have gone during the last message, or with nothing left to scan
		return
	}
	body, _ := json.Marshal(out)
	writeJSON(w, http.StatusOK, body)
}
