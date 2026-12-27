// Package jobsapi is the HTTP face of the job queue's reads and submission (spec 4.4): the handlers the daemon mounts. A handler is made
// for a surface: the local socket (the host's own person and App, who see everything) or TCP (a peer, who never sees an ad-hoc or
// fast-lane job). The package decides nothing about who may call; the daemon puts the pool token in front of the TCP routes and mounts
// submission on the socket only.
package jobsapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"

	"github.com/wake/purdex/internal/wwd/fault"
	"github.com/wake/purdex/internal/wwd/queue"
	"github.com/wake/purdex/internal/wwd/wire"
)

const (
	// maxBody bounds a submission (the biggest part is the argument list).
	maxBody = 1 << 20
	// maxLimit bounds ?limit= and ?newest=.
	maxLimit = wire.MaxJobsLimit
	// newestBudget bounds the jobs of a ?newest= answer, in encoded bytes. A count alone does not: one job can carry a submission and a
	// result of maxBody each, and the client stops reading at 8 MiB (client.maxBody).
	newestBudget = 6 << 20
)

// API serves one queue.
type API struct {
	q     *queue.Queue
	reuse Reuser       // nil: no submission is answered from a stored result
	fault *fault.Hooks // test hooks (nil: none)
	// afterHead is a test hook: it runs in List after the head was read and before the list is.
	afterHead func()
}

// New returns the API over q (the daemon's one queue).
func New(q *queue.Queue) *API { return &API{q: q} }

// WithFault is the API with the log-upload test hook (nil: none). The hook is for the C2 matrix and is off unless the config turns it on.
func (a *API) WithFault(h *fault.Hooks) *API { a.fault = h; return a }

// Reuser finds a stored result that answers a submission (spec §4.5). It must say no when it is unsure.
type Reuser interface {
	Lookup(ctx context.Context, s wire.JobSubmission) (wire.Result, bool)
}

// WithReuse is the API that answers a cacheable submission from a stored result (nil: never).
func (a *API) WithReuse(r Reuser) *API { a.reuse = r; return a }

// reused asks the Reuser only for a submission that may be answered from a stored result: a declared, cacheable task, not an
// undeclared command, no --no-cache, and a definition hash to compare on.
func (a *API) reused(ctx context.Context, s wire.JobSubmission) (wire.Result, bool) {
	if a.reuse == nil || !s.Cacheable || s.AdHoc || s.NoCache || s.DefHash == "" {
		return wire.Result{}, false
	}
	return a.reuse.Lookup(ctx, s)
}

var jobIDRe = regexp.MustCompile(`^j_[0-9A-Za-z_-]{1,64}$`)

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func badRequest(w http.ResponseWriter, msg string) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": msg})
}

// fail answers an error from the queue: not found, a refused transition (the job's state, as the wire's 409 body), a snapshot that cannot
// be pinned. Anything else is the host's own trouble: it is 500 and says only that, because the caller cannot act on a SQL error and must
// not be shown a path.
func fail(w http.ResponseWriter, err error) {
	var ce *queue.ConflictError
	var tooBig *http.MaxBytesError
	switch {
	case errors.Is(err, queue.ErrLogTooLarge), errors.As(err, &tooBig):
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "the log is too large"})
	case errors.Is(err, queue.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such job"})
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, wire.Conflict409{State: ce.State})
	case errors.Is(err, queue.ErrSnapshotRefused):
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": "the snapshot cannot be pinned"})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
	}
}

// jobID reads {id}; a path that is not a job id is not a job, so it is not found (it never reaches the queue or a file name).
func jobID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	if !jobIDRe.MatchString(id) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such job"})
		return "", false
	}
	return id, true
}

// Submit is POST /v1/jobs: the body is a wire.JobSubmission (with the git directory), decoded strictly; the answer is {id}. Mount it on
// the socket only: a job is always submitted on its own host.
func (a *API) Submit() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			badRequest(w, "request body too large or unreadable")
			return
		}
		s, err := wire.Decode[wire.JobSubmission](body)
		if err != nil {
			badRequest(w, err.Error())
			return
		}
		if res, ok := a.reused(r.Context(), s); ok {
			if resp, err := a.q.SubmitReused(r.Context(), s, res); err == nil {
				writeJSON(w, http.StatusOK, resp)
				return
			}
			// the stored result could not be recorded: run the job as if there had been none
		}
		resp, err := a.q.Submit(r.Context(), s)
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, resp)
	}
}

// fitNewest keeps, in order, the jobs whose encoding fits budget together, and reports whether any were left out. A job over the budget
// alone is left out and the ones after it still come: escaping can make one job several times its stored size ("<" is six bytes
// encoded), and a job that big cannot be read from GET /v1/jobs/{id} either.
func fitNewest(jobs []wire.Job, budget int) ([]wire.Job, bool) {
	kept, size, more := make([]wire.Job, 0, len(jobs)), 0, false
	for _, j := range jobs {
		b, _ := json.Marshal(j) // as writeJSON encodes it
		n := len(b) + 1
		if n > budget {
			more = true
			continue
		}
		if size+n > budget {
			return kept, true
		}
		kept, size = append(kept, j), size+n
	}
	return kept, more
}

// List is GET /v1/jobs with ?state=, ?submitter.session=, ?after=<cursor> and ?limit=. The answer always has the origin's cursor: the
// number of the last change in it, or the one asked with when there is nothing new. ?newest=<n> instead answers the newest n jobs, newest
// first, with no cursor, and is refused together with after or limit. Jobs come oldest change first, each once, in the
// state it is in now. For a peer the ad-hoc and fast-lane jobs are left out.
func (a *API) List(peer bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		f := queue.Filter{SubmitterSession: q.Get("submitter.session"), ForPeers: peer}
		if s := q.Get("state"); s != "" {
			st := wire.JobState(s)
			if !st.Valid() {
				badRequest(w, fmt.Sprintf("invalid state %q", s))
				return
			}
			f.States = []wire.JobState{st}
		}
		if q.Has("newest") {
			if q.Has("after") || q.Has("limit") {
				badRequest(w, "newest cannot be combined with after or limit")
				return
			}
			n, err := strconv.Atoi(q.Get("newest"))
			if err != nil || n < 1 || n > maxLimit {
				badRequest(w, fmt.Sprintf("newest must be between 1 and %d", maxLimit))
				return
			}
			// A new parameter name, not limit plus an order: a wwd from before it ignores what it does not know and answers all the jobs
			// (as today), never the oldest n.
			f.Newest, f.Limit = true, n
			jobs, err := a.q.List(r.Context(), f)
			if err != nil {
				fail(w, err)
				return
			}
			epoch, err := a.q.Epoch(r.Context())
			if err != nil {
				fail(w, err)
				return
			}
			jobs, more := fitNewest(jobs, newestBudget)
			writeJSON(w, http.StatusOK, wire.JobsListResponse{Jobs: jobs, Epoch: epoch, More: more})
			return
		}
		if s := q.Get("limit"); s != "" {
			n, err := strconv.Atoi(s)
			if err != nil || n < 1 || n > maxLimit {
				badRequest(w, fmt.Sprintf("limit must be between 1 and %d", maxLimit))
				return
			}
			f.Limit = n
		}
		after, err := queue.ParseCursor(q.Get("after"))
		if err != nil {
			badRequest(w, "invalid cursor")
			return
		}
		epoch, err := a.q.Epoch(r.Context())
		if err != nil {
			fail(w, err)
			return
		}
		// A cursor past the last change cannot be one this database made. The head is read first, and the cursor is judged on it: the head
		// only grows, so a cursor this database handed out is never past it, and a write that lands while the list is read cannot make a
		// cursor from another database look good after the fact (the changes below it would be skipped for ever).
		head, err := a.q.Head(r.Context())
		if err != nil {
			fail(w, err)
			return
		}
		if a.afterHead != nil {
			a.afterHead()
		}
		if after > head {
			writeJSON(w, http.StatusConflict, wire.CursorAhead{Reason: wire.CursorAheadReason, Head: queue.CursorString(head), Epoch: epoch})
			return
		}
		jobs, cursor, err := a.q.ListAfter(r.Context(), after, f)
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, wire.JobsListResponse{Jobs: jobs, Cursor: queue.CursorString(cursor), Epoch: epoch})
	}
}

// Get is GET /v1/jobs/{id}.
func (a *API) Get(peer bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := jobID(w, r)
		if !ok {
			return
		}
		var j wire.Job
		var err error
		if peer {
			j, err = a.q.GetForPeers(r.Context(), id)
		} else {
			j, err = a.q.Get(r.Context(), id)
		}
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, j)
	}
}

// Log is GET /v1/jobs/{id}/log: the stored log as plain text. It is the output of a command, so it is never to be taken for markup.
func (a *API) Log(peer bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := jobID(w, r)
		if !ok {
			return
		}
		rc, size, err := a.q.OpenLog(r.Context(), id, peer)
		if err != nil {
			fail(w, err)
			return
		}
		defer rc.Close()
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, io.LimitReader(rc, size))
	}
}

// Position is POST /v1/jobs/{id}/position with a wire.PositionRequest: the manual place of a queued job (spec 4.6). The answer is the job
// as it is then; a job that is not queued is a 409 with its state. Mount it on the socket only: the place is the person's to set on
// the host the job is queued on.
func (a *API) Position() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := jobID(w, r)
		if !ok {
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			badRequest(w, "request body too large or unreadable")
			return
		}
		req, err := wire.Decode[wire.PositionRequest](body) // strict, and it validates
		if err != nil {
			badRequest(w, err.Error())
			return
		}
		j, err := a.q.SetPosition(r.Context(), id, req.Position)
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, j)
	}
}

// Cancel is POST /v1/jobs/{id}/cancel: a queued job ends at once, a held one is asked to stop at its next heartbeat. The answer is the job
// as it is then; a job that has ended is a 409 with its state.
func (a *API) Cancel(peer bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := jobID(w, r)
		if !ok {
			return
		}
		var j wire.Job
		var err error
		if peer {
			j, err = a.q.CancelForPeers(r.Context(), id)
		} else {
			j, err = a.q.Cancel(r.Context(), id)
		}
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, j)
	}
}
