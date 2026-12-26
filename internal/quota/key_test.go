package quota

import "testing"

func TestSourceKey(t *testing.T) {
	for _, c := range []struct {
		src  Source
		want string
	}{
		{NewClaude("/h", "/h/a", "", nil), "claude:/h/a"},
		{NewCodex("/h/c", ""), "codex:/h/c"},
		{NewGrok("/h/g", ""), "grok"},
		{NewGemini("/h", ""), "gemini"},
	} {
		if got := c.src.Key(); got != c.want {
			t.Errorf("%T key = %q, want %q", c.src, got, c.want)
		}
	}
}
