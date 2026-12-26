package session

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wake/purdex/internal/accounts"
	"github.com/wake/purdex/internal/devices"
	"github.com/wake/purdex/internal/tmux"
)

type fakeChooser struct {
	byAccount map[string][]string // "provider/id" -> env
	byConv    map[string][]string
	selected  []string
}

func (f fakeChooser) EnvForAccount(p, id string) ([]string, error) {
	if env, ok := f.byAccount[p+"/"+id]; ok {
		return env, nil
	}
	return nil, accounts.ErrUnavailable
}

func (f fakeChooser) EnvForConversation(s string) []string {
	if env, ok := f.byConv[s]; ok {
		return env
	}
	return f.selected
}

func postCreate(t *testing.T, mod *SessionModule, body string, ctx func(context.Context) context.Context) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	mod.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/sessions", strings.NewReader(body))
	if ctx != nil {
		req = req.WithContext(ctx(req.Context()))
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func asAdmin(c context.Context) context.Context { return devices.WithAdmin(c) }
func asDevice(c context.Context) context.Context {
	return devices.WithPrincipal(devices.WithAdmin(c), devices.Principal{ID: "d_aaaaaaaaaaaa"})
}

func chooserModule(t *testing.T) (*SessionModule, *tmux.FakeExecutor) {
	mod, _, fake := newTestModule(t)
	mod.core.Registry.Register(accounts.EnvKey, fakeEnvSource{"CODEX_HOME=/selected"})
	mod.core.Registry.Register(accounts.ChooserKey, fakeChooser{
		byAccount: map[string][]string{"claude/0a1b2c3d": {"CLAUDE_CONFIG_DIR=/b"}, "claude/default": nil},
		byConv:    map[string][]string{"conv-1": {"CLAUDE_CONFIG_DIR=/a"}},
		selected:  []string{"CODEX_HOME=/selected"},
	})
	return mod, fake
}

func TestCreate_AccountPicksTheEnv(t *testing.T) {
	mod, fake := chooserModule(t)
	rec := postCreate(t, mod, `{"name":"on-b","cwd":"`+t.TempDir()+`","account":"claude/0a1b2c3d"}`, asAdmin)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"CLAUDE_CONFIG_DIR=/b"}, fake.SessionEnv("on-b"))
	rec = postCreate(t, mod, `{"name":"on-default","cwd":"`+t.TempDir()+`","account":"claude/default"}`, asAdmin)
	require.Equal(t, 201, rec.Code)
	assert.Empty(t, fake.SessionEnv("on-default"), "default beats the selected account")
}

func TestCreate_UnavailableAccountIs409AndCreatesNothing(t *testing.T) {
	mod, fake := chooserModule(t)
	for _, a := range []string{"claude/00000000", "nonsense", "claude/"} {
		rec := postCreate(t, mod, `{"name":"nope","cwd":"`+t.TempDir()+`","account":"`+a+`"}`, asAdmin)
		assert.Equal(t, 409, rec.Code, a)
		assert.Contains(t, rec.Body.String(), "account not available")
		assert.False(t, fake.HasSession("nope"))
	}
	mod2, _, _ := newTestModule(t) // no accounts module at all
	rec := postCreate(t, mod2, `{"name":"nope","cwd":"`+t.TempDir()+`","account":"claude/default"}`, asAdmin)
	assert.Equal(t, 409, rec.Code)
}

func TestCreate_DeviceTokenPicksNoAccountNorConversation(t *testing.T) {
	mod, fake := chooserModule(t)
	dir := t.TempDir()
	assert.Equal(t, 403, postCreate(t, mod, `{"name":"d1","cwd":"`+dir+`","account":"claude/0a1b2c3d"}`, asDevice).Code)
	assert.Equal(t, 403, postCreate(t, mod, `{"name":"d2","cwd":"`+dir+`","account":"claude/0a1b2c3d","conversation":"conv-1"}`, asDevice).Code)
	assert.Equal(t, 403, postCreate(t, mod, `{"name":"d3","cwd":"`+dir+`","account":"claude/0a1b2c3d"}`, nil).Code, "no principal at all")
	assert.False(t, fake.HasSession("d1") || fake.HasSession("d2") || fake.HasSession("d3"))
	// A conversation id names an account too: from a phone it is ignored, and the session starts as one from an old client.
	rec := postCreate(t, mod, `{"name":"d4","cwd":"`+dir+`","conversation":"conv-1"}`, asDevice)
	require.Equal(t, 201, rec.Code)
	assert.Equal(t, []string{"CODEX_HOME=/selected"}, fake.SessionEnv("d4"))
}

func TestCreate_ConversationAndPrecedence(t *testing.T) {
	mod, fake := chooserModule(t)
	dir := t.TempDir()
	require.Equal(t, 201, postCreate(t, mod, `{"name":"c1","cwd":"`+dir+`","conversation":"unknown"}`, asAdmin).Code)
	assert.Equal(t, []string{"CODEX_HOME=/selected"}, fake.SessionEnv("c1"), "no record: the selected accounts")
	require.Equal(t, 201, postCreate(t, mod, `{"name":"c2","cwd":"`+dir+`","conversation":"conv-1","account":"claude/0a1b2c3d"}`, asAdmin).Code)
	assert.Equal(t, []string{"CLAUDE_CONFIG_DIR=/b"}, fake.SessionEnv("c2"), "account wins")
	require.Equal(t, 201, postCreate(t, mod, `{"name":"c3","cwd":"`+dir+`"}`, asAdmin).Code)
	assert.Equal(t, []string{"CODEX_HOME=/selected"}, fake.SessionEnv("c3"), "neither: as before")
}

func TestCreate_ConversationWithoutAnAccountsServiceIsAsBefore(t *testing.T) {
	mod, _, fake := newTestModule(t)
	rec := postCreate(t, mod, `{"name":"c1","cwd":"`+t.TempDir()+`","conversation":"conv-1"}`, nil)
	require.Equal(t, 201, rec.Code)
	assert.Empty(t, fake.SessionEnv("c1"))
}
