package fs

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/core"
)

func watchPost(m *FsModule, raw string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/fs/watch", bytes.NewReader([]byte(raw)))
	w := httptest.NewRecorder()
	m.handleWatch(w, req)
	return w
}

func watchBody(client string, paths ...string) string {
	b, _ := json.Marshal(map[string]any{"client": client, "paths": paths})
	return string(b)
}

func TestWatchHandler_BadRequestsAre400(t *testing.T) {
	m := New()
	for name, body := range map[string]string{
		"missing client":     `{"paths":["/a"]}`,
		"odd client":         watchBody("a b", "/a"),
		"long client":        watchBody(strings.Repeat("x", 65), "/a"),
		"relative":           watchBody("c", "a/b"),
		"dotdot":             watchBody("c", "/a/../b"),
		"double slash":       watchBody("c", "/a//b"),
		"trailing slash":     watchBody("c", "/a/"),
		"not json":           `nope`,
		"one bad of several": watchBody("c", "/ok", "/a/"),
	} {
		w := watchPost(m, body)
		assert.Equal(t, http.StatusBadRequest, w.Code, name)
		assert.Contains(t, w.Body.String(), "invalid_request", name)
	}
	assert.Empty(t, m.watch.clients, "nothing is partly accepted")
}

func TestWatchHandler_LimitsAre400And429(t *testing.T) {
	m := New()
	var many []string
	for i := 0; i < 201; i++ {
		many = append(many, "/p"+strings.Repeat("x", i%7)+string(rune('a'+i/26))+string(rune('a'+i%26)))
	}
	assert.Equal(t, http.StatusBadRequest, watchPost(m, watchBody("c", many...)).Code)
	for c := 0; c < 5; c++ {
		var ps []string
		for i := 0; i < 200; i++ {
			ps = append(ps, "/"+string(rune('a'+c))+"/"+string(rune('a'+i/26))+string(rune('a'+i%26)))
		}
		require.Equal(t, http.StatusOK, watchPost(m, watchBody(string(rune('a'+c)), ps...)).Code)
	}
	w := watchPost(m, watchBody("z", "/new"))
	assert.Equal(t, http.StatusTooManyRequests, w.Code)
	assert.Contains(t, w.Body.String(), "watch_full")
}

func TestWatchHandler_SuccessShapeOrderAndCancel(t *testing.T) {
	m := New()
	w := watchPost(m, watchBody("c", "/b", "/a", "/b"))
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var resp struct {
		TTLSeconds int         `json:"ttlSeconds"`
		Files      []watchFile `json:"files"`
	}
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resp))
	assert.Equal(t, 60, resp.TTLSeconds)
	assert.Equal(t, []string{"/b=settling", "/a=settling"}, states(resp.Files), "request order, deduplicated")

	w = watchPost(m, watchBody("c"))
	require.Equal(t, http.StatusOK, w.Code)
	assert.Contains(t, w.Body.String(), `"files":[]`)
	assert.Empty(t, m.watch.clients)
}

func TestWatchEmit_FsChangedGoesToFsV1ConnectionsOnly(t *testing.T) {
	m := newTestFsModule(t, newFakeSessionProvider())
	want := m.events.AddTestSubscriberWith(core.FeatureFsV1)
	defer m.events.RemoveTestSubscriber(want)
	other := m.events.AddTestSubscriberWith(core.FeatureReadsV1)
	defer m.events.RemoveTestSubscriber(other)

	size := int64(3)
	m.watch.emit([]watchFile{{Path: "/a", State: "ok", Size: &size, Stamp: "s"}})

	select {
	case b := <-want.SendCh():
		var ev core.HostEvent
		require.NoError(t, json.Unmarshal(b, &ev))
		assert.Equal(t, "fs.changed", ev.Type)
		assert.Empty(t, ev.Session)
		var v struct{ Files []watchFile }
		require.NoError(t, json.Unmarshal([]byte(ev.Value), &v))
		require.Len(t, v.Files, 1)
		assert.Equal(t, "/a", v.Files[0].Path)
	default:
		t.Fatal("the fs.v1 connection got nothing")
	}
	select {
	case <-other.SendCh():
		t.Fatal("a connection that did not ask for fs.v1 got fs.changed")
	default:
	}
}

func TestWatchEmit_NoCoreSendsNothing(t *testing.T) {
	New().emitChanged([]watchFile{{Path: "/a", State: "missing"}}) // must not panic
}

// The whole path, with the real route, the real period goroutine and a real file: subscribe, change it, and an fs=v1
// connection is told; after Stop nothing polls.
func TestWatch_AChangeOnDiskReachesAnFsV1Connection(t *testing.T) {
	m := newTestFsModule(t, newFakeSessionProvider())
	m.watch.interval = 2 * time.Millisecond
	sub := m.events.AddTestSubscriberWith(core.FeatureFsV1)
	defer m.events.RemoveTestSubscriber(sub)
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	require.NoError(t, m.Start(context.Background()))
	path := filepath.Join(t.TempDir(), "a.txt")
	require.NoError(t, os.WriteFile(path, []byte("one"), 0o644))

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/fs/watch", strings.NewReader(watchBody("win-1", path))))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	told := func(size int64) func() bool {
		return func() bool {
			for {
				select {
				case b := <-sub.SendCh():
					var ev core.HostEvent
					require.NoError(t, json.Unmarshal(b, &ev))
					var v struct{ Files []watchFile }
					require.NoError(t, json.Unmarshal([]byte(ev.Value), &v))
					if ev.Type == "fs.changed" && len(v.Files) == 1 && v.Files[0].Path == path && v.Files[0].State == "ok" && *v.Files[0].Size == size {
						return true
					}
				default:
					return false
				}
			}
		}
	}
	eventually(t, "the state it settled on", told(3))
	require.NoError(t, os.WriteFile(path, []byte("three"), 0o644))
	eventually(t, "the change", told(5))

	require.NoError(t, m.Stop(context.Background()))
	assert.False(t, m.watch.isRunning())
}
