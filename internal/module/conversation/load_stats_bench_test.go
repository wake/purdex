package conversation

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/store"
)

// discard is a ResponseWriter that keeps nothing, so the benchmark measures the handler.
type discard struct{ h http.Header }

func (d discard) Header() http.Header         { return d.h }
func (d discard) Write(b []byte) (int, error) { return io.Discard.Write(b) }
func (d discard) WriteHeader(int)             {}

// BenchmarkNewestPageHit is a cached conversation of about 2 MB answering its newest page, with and without the load
// measurement (spec: less than 0.1 ms more).
func BenchmarkNewestPageHit(b *testing.B) {
	var rows strings.Builder
	for i := range 400 {
		rows.WriteString(userRow(fmt.Sprintf("u%d", i), float64(i*2), fmt.Sprintf("question %d", i)) + "\n")
		rows.WriteString(assistantRow(fmt.Sprintf("a%d", i), float64(i*2+1), obj{"type": "text", "text": strings.Repeat("answer ", 600)}) + "\n")
	}
	for _, measured := range []bool{false, true} {
		b.Run(fmt.Sprintf("measured=%v", measured), func(b *testing.B) {
			home, err := filepath.EvalSymlinks(b.TempDir())
			if err != nil {
				b.Fatal(err)
			}
			p := filepath.Join(home, ".claude", "projects", "-work-x", sid+".jsonl")
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				b.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(rows.String()), 0o644); err != nil {
				b.Fatal(err)
			}
			m := &Module{core: core.New(core.CoreDeps{Config: &config.Config{HostID: "h1:abc"}}), maxBody: maxBody, feed: &fakeFeed{},
				cache: convfeed.NewCache(convfeed.CacheOptions{}), resolver: &convfeed.Resolver{Home: home, Owners: &fakeOwners{}}}
			if measured {
				meta, err := store.OpenMeta(filepath.Join(b.TempDir(), "meta.db"))
				if err != nil {
					b.Fatal(err)
				}
				defer meta.Close()
				m.WithLoadStore(meta.ConversationLoads(), time.Now())
				defer m.Close()
			}
			mux := http.NewServeMux()
			m.RegisterRoutes(mux)
			req := httptest.NewRequest("GET", loadURL, nil)
			mux.ServeHTTP(discard{http.Header{}}, req) // the first read, outside the timing
			for b.Loop() {
				mux.ServeHTTP(discard{http.Header{}}, req)
			}
			b.ReportMetric(float64(rows.Len())/1e6, "MB")
		})
	}
}
