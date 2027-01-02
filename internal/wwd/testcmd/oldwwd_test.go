package testcmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/wwd/wire"
)

// A host whose wwd is from before ./... was a package pattern sends the job back unstarted. Its words alone do not say that the other end
// may be old: the report says so, and which host it is, for the one who waits and for the one who looks the job up later.
func TestARefusalOfAPatternThisPdxTakesSaysTheWWDMayBeOlder(t *testing.T) {
	said := `args_invalid: package "./..." is not a package pattern`
	job := wire.Job{ID: "j_01JC", Task: "race", State: wire.StateFailed,
		Result: &wire.Result{Host: "air26", Summary: &wire.Summary{Failures: []wire.Failure{}, Tail: []string{said}}}}
	api := &fakeAPI{job: job}
	dir := noManifestRepo(t)
	os.MkdirAll(filepath.Join(dir, ".wwd"), 0o755)
	os.WriteFile(filepath.Join(dir, ".wwd/tasks.toml"), []byte("[tasks.race]\nrun = \"go test -race -json {packages}\"\nargs = \"packages\"\nclass = \"merge\"\n"), 0o644)
	code, out, errOut := run(t, Options{Args: args(t, "race", "./..."), API: api, Dir: dir})
	if code != ExitFailed || api.submitted != 1 {
		t.Fatalf("code %d submitted %d\nout: %s\nerr: %s", code, api.submitted, out, errOut)
	}
	for _, want := range []string{"race  failed  j_01JC  (air26)", said, "note: the wwd on air26 may be older than this pdx", "nothing ran"} {
		if !strings.Contains(out, want) {
			t.Errorf("the report lacks %q:\n%s", want, out)
		}
	}

	for name, edit := range map[string]func(*wire.Result){
		"a pattern refused here too": func(r *wire.Result) {
			r.Summary.Tail = []string{`args_invalid: package "../x" is not a package pattern`}
		},
		"another refusal": func(r *wire.Result) { r.Summary.Tail = []string{"args_invalid: task race needs at least one package"} },
		"a job that ran":  func(r *wire.Result) { r.Exit = ip(1) },
		"a job that ran and was ended without an exit": func(r *wire.Result) { now := time.Now(); r.StartedAt, r.Reason = &now, "timeout" },
		"no summary":              func(r *wire.Result) { r.Summary = nil },
		"no tail":                 func(r *wire.Result) { r.Summary.Tail = nil },
		"the words in the middle": func(r *wire.Result) { r.Summary.Tail = []string{"x", said} },
	} {
		res, sum := *job.Result, *job.Result.Summary
		res.Summary = &sum
		edit(&res)
		j := job
		j.Result = &res
		if r := ReportOfJob(j); len(r.Notes) != 0 {
			t.Errorf("%s: notes %q, want none", name, r.Notes)
		}
	}
}
