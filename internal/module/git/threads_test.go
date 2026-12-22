package git

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func cmt(author any, body, url string) map[string]any {
	var a any
	if author != nil {
		a = map[string]any{"login": author}
	}
	return map[string]any{"author": a, "body": body, "url": url}
}

func node(resolved, outdated bool, path string, line, orig any, total int, cs ...map[string]any) map[string]any {
	return map[string]any{"isResolved": resolved, "isOutdated": outdated, "path": path, "line": line, "originalLine": orig,
		"comments": map[string]any{"totalCount": total, "nodes": cs}}
}

func threadsJSON(nodes ...map[string]any) string {
	b, _ := json.Marshal(map[string]any{"data": map[string]any{"repository": map[string]any{"pullRequest": map[string]any{
		"reviewThreads": map[string]any{"totalCount": len(nodes), "nodes": nodes}}}}})
	return string(b)
}

func threadsOf(t *testing.T, out string) ([]Thread, int, error) {
	t.Helper()
	bin, _ := fakeGH(t, step{out: out})
	return ghRunner{bin: bin}.threads(context.Background(), "o", "r", 12)
}

func TestGH_Threads(t *testing.T) {
	one := func(n int) map[string]any {
		return cmt("alice", fmt.Sprintf("c%d", n), fmt.Sprintf("https://github.com/o/r/pull/12#discussion_r%d", n))
	}
	t.Run("unresolved only, current before outdated, outdated by its original line", func(t *testing.T) {
		got, omitted, err := threadsOf(t, threadsJSON(
			node(false, true, "old.go", nil, 7, 1, one(1)),
			node(true, false, "done.go", 3, 3, 1, one(2)),
			node(false, false, "new.go", 10, 10, 1, one(3)),
			node(false, true, "gone.go", nil, nil, 1, one(4)),
		))
		require.NoError(t, err)
		assert.Equal(t, 0, omitted)
		require.Len(t, got, 3)
		assert.Equal(t, Thread{Path: "new.go", Line: 10, URL: "https://github.com/o/r/pull/12#discussion_r3", Comments: []Comment{{Author: "alice", Body: "c3"}}}, got[0])
		assert.Equal(t, Thread{Path: "old.go", Line: 7, Outdated: true, URL: "https://github.com/o/r/pull/12#discussion_r1", Comments: []Comment{{Author: "alice", Body: "c1"}}}, got[1])
		assert.Equal(t, 0, got[2].Line)
	})
	t.Run("more than 20 threads", func(t *testing.T) {
		var ns []map[string]any
		for i := 0; i < 25; i++ {
			ns = append(ns, node(false, false, fmt.Sprintf("f%02d.go", i), i, i, 1, one(i)))
		}
		got, omitted, err := threadsOf(t, threadsJSON(ns...))
		require.NoError(t, err)
		assert.Len(t, got, 20)
		assert.Equal(t, 5, omitted)
		assert.Equal(t, "f00.go", got[0].Path, "gh's order")
	})
	t.Run("more than 3 comments", func(t *testing.T) {
		got, _, err := threadsOf(t, threadsJSON(node(false, false, "a.go", 1, 1, 7, one(1), one(2), one(3))))
		require.NoError(t, err)
		assert.Len(t, got[0].Comments, 3)
		assert.Equal(t, 4, got[0].CommentsOmitted)
	})
	t.Run("a gh that hands over more comments than asked for: still 3, and the link is the first one's", func(t *testing.T) {
		got, _, err := threadsOf(t, threadsJSON(node(false, false, "a.go", 1, 1, 5, one(1), one(2), one(3), one(4), one(5))))
		require.NoError(t, err)
		require.Len(t, got[0].Comments, 3)
		assert.Equal(t, "c3", got[0].Comments[2].Body)
		assert.Equal(t, 2, got[0].CommentsOmitted)
		assert.Equal(t, "https://github.com/o/r/pull/12#discussion_r1", got[0].URL)
	})
	t.Run("a comment hidden on the page is left out, and a thread with nothing left is not listed", func(t *testing.T) {
		hidden := func(n int) map[string]any {
			c := one(n)
			c["isMinimized"] = true
			return c
		}
		got, omitted, err := threadsOf(t, threadsJSON(
			node(false, false, "spam.go", 1, 1, 2, hidden(1), hidden(2)),
			node(false, false, "a.go", 1, 1, 4, hidden(3), one(4), one(5)),
		))
		require.NoError(t, err)
		require.Len(t, got, 1)
		assert.Zero(t, omitted)
		assert.Equal(t, "a.go", got[0].Path)
		assert.Equal(t, []Comment{{Author: "alice", Body: "c4"}, {Author: "alice", Body: "c5"}}, got[0].Comments)
		assert.Equal(t, 2, got[0].CommentsOmitted, "what is not listed, hidden ones too")
		assert.Equal(t, "https://github.com/o/r/pull/12#discussion_r3", got[0].URL, "the thread's link is still its first comment")
	})
	t.Run("hidden comments do not use up the three, and a thread whose visible ones were not fetched stays", func(t *testing.T) {
		hidden := func(n int) map[string]any {
			c := one(n)
			c["isMinimized"] = true
			return c
		}
		var all []map[string]any
		for i := 1; i <= 10; i++ {
			all = append(all, hidden(i))
		}
		got, _, err := threadsOf(t, threadsJSON(
			node(false, false, "mixed.go", 1, 1, 7, hidden(1), hidden(2), hidden(3), one(4), one(5), one(6), one(7)),
			node(false, false, "behind.go", 2, 2, 12, all...),
		))
		require.NoError(t, err)
		require.Len(t, got, 2)
		assert.Equal(t, []Comment{{Author: "alice", Body: "c4"}, {Author: "alice", Body: "c5"}, {Author: "alice", Body: "c6"}}, got[0].Comments)
		assert.Equal(t, 4, got[0].CommentsOmitted)
		assert.Equal(t, "behind.go", got[1].Path, "two more comments were not fetched: they may be visible")
		assert.Empty(t, got[1].Comments)
		assert.Equal(t, 12, got[1].CommentsOmitted)
		assert.Equal(t, "https://github.com/o/r/pull/12#discussion_r1", got[1].URL)
	})
	t.Run("a long path and a long author", func(t *testing.T) {
		got, _, err := threadsOf(t, threadsJSON(node(false, false, strings.Repeat("世", 200), 1, 1, 1, cmt(strings.Repeat("é", 100), "hi", ""))))
		require.NoError(t, err)
		assert.Equal(t, strings.Repeat("世", 100), got[0].Path, "300 bytes, on a character boundary")
		assert.Equal(t, strings.Repeat("é", 40), got[0].Comments[0].Author, "80 bytes")
	})
	t.Run("long and many-lined bodies", func(t *testing.T) {
		long := cmt("a", strings.Repeat("é", 500), "")
		lines := cmt("a", strings.Repeat("x\n", 40), "")
		got, _, err := threadsOf(t, threadsJSON(node(false, false, "a.go", 1, 1, 2, long, lines)))
		require.NoError(t, err)
		assert.LessOrEqual(t, len(got[0].Comments[0].Body), 800)
		assert.True(t, got[0].Comments[0].Truncated)
		assert.Equal(t, 15, strings.Count(got[0].Comments[1].Body, "\n")+1)
		assert.True(t, got[0].Comments[1].Truncated)
	})
	t.Run("an author whose account is gone", func(t *testing.T) {
		got, _, err := threadsOf(t, threadsJSON(node(false, false, "a.go", 1, 1, 1, cmt(nil, "hi", ""))))
		require.NoError(t, err)
		assert.Equal(t, Comment{Author: "", Body: "hi"}, got[0].Comments[0])
	})
	t.Run("nothing unresolved is an empty list", func(t *testing.T) {
		got, omitted, err := threadsOf(t, threadsJSON())
		require.NoError(t, err)
		assert.NotNil(t, got)
		assert.Empty(t, got)
		assert.Equal(t, 0, omitted)
	})
	t.Run("errors, a missing pull request, junk", func(t *testing.T) {
		for _, out := range []string{
			`{"data":{"repository":{"pullRequest":null}},"errors":[{"type":"NOT_FOUND","message":"x"}]}`,
			`{"data":{"repository":{"pullRequest":null}}}`,
			`{"data":null}`,
			`{"errors":[{"message":"x"}]}`,
			`not json`,
		} {
			_, _, err := threadsOf(t, out)
			assert.ErrorIs(t, err, errProviderFailed, out)
		}
		_, _, err := threadsOf(t, strings.Replace(threadsJSON(), `"data"`, `"errors":[{"message":"partial"}],"data"`, 1))
		assert.ErrorIs(t, err, errProviderFailed, "an answer that carries errors is not trusted")
	})
}

func TestGH_ThreadsEveryFieldIsCleaned(t *testing.T) {
	const bad = "\x1b[201~"
	c := cmt("al"+bad+"ice\x00", "body"+bad+"\x00\x1b]0;t\x07 end\x1b[31m", "https://x/"+bad)
	got, _, err := threadsOf(t, threadsJSON(node(false, false, "a/"+bad+"b\x00.go\n", 1, 1, 1, c)))
	require.NoError(t, err)
	b, _ := json.Marshal(got)
	for _, s := range []string{"\x1b", "\x00", "\\u001b", "\\u0000", "\\u0007"} {
		assert.NotContains(t, string(b), s)
	}
	assert.Equal(t, "a/b.go", got[0].Path)
	assert.Equal(t, "alice", got[0].Comments[0].Author)
	assert.Equal(t, "body end", got[0].Comments[0].Body)
	assert.Equal(t, "", got[0].URL, "a link that changed under cleaning is no link")
}

func TestGH_ThreadsArguments(t *testing.T) {
	bin, dir := fakeGH(t, step{out: threadsJSON()})
	_, _, err := ghRunner{bin: bin}.threads(context.Background(), "o", "r", 12)
	require.NoError(t, err)
	args := strings.Split(strings.TrimSuffix(readFile(t, dir, "args.1"), "\n"), "\n")
	require.Len(t, args, 10)
	assert.Equal(t, []string{"api", "graphql", "-f"}, args[:3])
	assert.Equal(t, "query="+threadsQuery, args[3])
	assert.Contains(t, threadsQuery, "reviewThreads(last:100)", "past 100 threads it is the newest that count")
	assert.Contains(t, threadsQuery, "comments(first:10){totalCount nodes{isMinimized ", "more than the three that go out: hidden ones are skipped")
	assert.Equal(t, []string{"-f", "owner=o", "-f", "name=r", "-F", "number=12"}, args[4:])
	assert.NotContains(t, args, "-X")
	assert.NotContains(t, threadsQuery, "mutation")
}
