package profiles

import (
	"encoding/json"
	"fmt"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/wake/purdex/internal/profilehash"
)

// cpuTime is the CPU this whole process has used, every goroutine included. Unlike the clock it does not count waiting for a
// core on a busy host. No test in this package is parallel, so little besides the caller's own work is in it.
func cpuTime(t *testing.T) time.Duration {
	t.Helper()
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		t.Fatal(err)
	}
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// appendSections builds a stored section of n tabs and an incoming one that appends n more.
func appendSections(t *testing.T, n int) (Section, Section) {
	t.Helper()
	var oldOrder, oldTabs, order, tabs []string
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("o%d", i)
		oldOrder = append(oldOrder, `"`+id+`"`)
		oldTabs = append(oldTabs, `"`+id+`":{}`)
	}
	order = append(order, oldOrder...)
	tabs = append(tabs, oldTabs...)
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("n%d", i)
		order = append(order, `"`+id+`"`)
		tabs = append(tabs, fmt.Sprintf(`"%s":{"id":"%s","pinned":false,"locked":false,"createdAt":1,"layout":{}}`, id, id))
	}
	build := func(o, tb []string) string {
		return `{"order":[` + strings.Join(o, ",") + `],"tabs":{` + strings.Join(tb, ",") + `}}`
	}
	stored, next := build(oldOrder, oldTabs), build(order, tabs)
	h, err := profilehash.Sum([]byte(next))
	if err != nil {
		t.Fatal(err)
	}
	return Section{Payload: []byte(stored), Fingerprint: "f", Ordinal: 1}, Section{Payload: []byte(next), Hash: h, Fingerprint: "f", Ordinal: 1}
}

// The guard is linear in the payload (a per-id scan of the stored order made it quadratic). A time limit fails on a busy
// host, so the guard's CPU time is compared with the CPU time of just parsing the same payloads. profilehash.Sum is left out
// of that baseline, so a non-linear Sum is caught too. Measured ratio: about 5-6 when linear, above 20 with a per-id scan;
// 12 is the geometric middle.
func TestDeviceAppendGuard_StaysLinearWithManyTabs(t *testing.T) {
	const n = 30000
	const limit = 12.0
	stored, in := appendSections(t, n)
	measure := func(f func() error) time.Duration {
		runtime.GC()
		defer debug.SetGCPercent(debug.SetGCPercent(-1)) // collector cost depends on the rest of the process
		start := cpuTime(t)
		if err := f(); err != nil {
			t.Fatal(err)
		}
		return cpuTime(t) - start
	}
	guard := func() error { return deviceAppendGuard(stored, in) }
	parse := func() error {
		for _, raw := range []json.RawMessage{stored.Payload, in.Payload} {
			var v any
			if err := json.Unmarshal(raw, &v); err != nil {
				return err
			}
		}
		return nil
	}
	// Interleaved, and the minimum of each, so a slow spell does not land on one side only.
	var minGuard, minParse time.Duration
	for i := 0; i < 3; i++ {
		g, p := measure(guard), measure(parse)
		if i == 0 || g < minGuard {
			minGuard = g
		}
		if i == 0 || p < minParse {
			minParse = p
		}
	}
	if minParse <= 0 {
		t.Fatal("no CPU time measured for parsing, cannot form a ratio")
	}
	ratio := float64(minGuard) / float64(minParse)
	t.Logf("CPU ratio %.2f (guard %v, parse %v, limit %.1f)", ratio, minGuard, minParse, limit)
	if ratio >= limit {
		t.Fatalf("the guard is not linear: guard %v CPU, parsing %v CPU, ratio %.2f, limit %.1f", minGuard, minParse, ratio, limit)
	}
}
