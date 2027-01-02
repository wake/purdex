package conversation

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wake/purdex/internal/store"
)

func (e *env) postOpened(url, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, httptest.NewRequest("POST", url, strings.NewReader(body)))
	return w
}

const openedURL = loadURL + "/opened"

const openedBody = `{"view":"deck","ms":120.5,"resolve_ms":30,"outcome":"shown","held":true,"first":false}`

func TestOpened_IsRecorded(t *testing.T) {
	e, f := loadEnv(t)
	before := time.Now().UnixMilli()
	require.Equal(t, http.StatusNoContent, e.postOpened(openedURL, openedBody).Code)
	o := recv(t, f.opens)
	assert.GreaterOrEqual(t, o.At, before)
	o.At = 0
	assert.Equal(t, store.ConversationOpen{Provider: "claude", SessionID: sid, View: "deck", Ms: 120.5, ResolveMs: 30, Outcome: "shown", Held: true}, o)
	for _, body := range []string{
		`{"view":"chat","ms":0,"resolve_ms":0,"outcome":"failed","held":false,"first":true}`,
		`{"view":"chat","ms":3600000,"resolve_ms":3600000,"outcome":"left","held":false,"first":true}`,
	} {
		require.Equal(t, http.StatusNoContent, e.postOpened(openedURL, body).Code, body)
		recv(t, f.opens)
	}
}

func TestOpened_BadInputIsRefused(t *testing.T) {
	e, f := loadEnv(t)
	swap := func(old, new string) string { return strings.Replace(openedBody, old, new, 1) }
	for _, c := range []struct {
		url, body string
		code      int
	}{
		{"/api/conversations/nope/" + sid + "/opened", openedBody, 404},
		{"/api/conversations/claude/not-a-uuid/opened", openedBody, 400},
		{openedURL, "", 400},
		{openedURL, "null", 400},
		{openedURL, swap(`"deck"`, `"terminal"`), 400},
		{openedURL, swap(`"shown"`, `"other"`), 400},
		{openedURL, swap(`120.5`, `-1`), 400},
		{openedURL, swap(`120.5`, `3600001`), 400},
		{openedURL, swap(`:30`, `:-1`), 400},
		{openedURL, swap(`:30`, `:3600001`), 400},
		{openedURL, swap(`{`, `{"title":"x",`), 400},
		{openedURL, openedBody + `{}`, 400},
		{openedURL, swap(`{`, `{`+strings.Repeat(" ", 1024)), 413},
	} {
		assert.Equal(t, c.code, e.postOpened(c.url, c.body).Code, "%s %.80s", c.url, c.body)
	}
	require.NoError(t, e.mod.Close())
	assert.Empty(t, f.opens)
}

func TestOpened_WithoutAStoreAnswers204(t *testing.T) {
	e := newEnv(t)
	assert.Equal(t, http.StatusNoContent, e.postOpened(openedURL, openedBody).Code)
}
