package profiles

import (
	"fmt"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/wake/purdex/internal/profilehash"
)

// cpuTime is the CPU this process has used. Unlike the clock it does not count waiting for a core on a busy host. No test in
// this package is parallel, so what is measured is the caller's own work.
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
// host, so this compares CPU time at two sizes: 4x the tabs costs about 4x when linear and 16x when quadratic.
func TestDeviceAppendGuard_StaysLinearWithManyTabs(t *testing.T) {
	const small, large = 7500, 30000
	const limit = 8.0 // geometric middle of 4 and 16
	smallStored, smallIn := appendSections(t, small)
	largeStored, largeIn := appendSections(t, large)
	measure := func(stored, in Section) time.Duration {
		runtime.GC() // keep earlier garbage out of this measurement
		start := cpuTime(t)
		if err := deviceAppendGuard(stored, in); err != nil {
			t.Fatal(err)
		}
		return cpuTime(t) - start
	}
	// Interleaved, and the minimum of each, so a slow spell does not land on one size only.
	var minSmall, minLarge time.Duration
	for i := 0; i < 3; i++ {
		s, l := measure(smallStored, smallIn), measure(largeStored, largeIn)
		if i == 0 || s < minSmall {
			minSmall = s
		}
		if i == 0 || l < minLarge {
			minLarge = l
		}
	}
	if minSmall <= 0 {
		t.Fatalf("no CPU time measured for %d tabs, cannot form a ratio", small)
	}
	ratio := float64(minLarge) / float64(minSmall)
	t.Logf("CPU ratio %.2f (%d tabs: %v, %d tabs: %v)", ratio, small, minSmall, large, minLarge)
	if ratio >= limit {
		t.Fatalf("the guard is not linear: %v CPU for %d tabs, %v CPU for %d tabs, ratio %.2f, limit %.1f", minSmall, small, minLarge, large, ratio, limit)
	}
}
