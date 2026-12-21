package git

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLookup_RemembersTheLastStatusOfEachRootAndScope(t *testing.T) {
	d := repoWithChange(t)
	m := New()
	st, err := m.runStatus(d, "uncommitted")
	require.NoError(t, err)
	f, ok := m.lookup(d, "uncommitted", st.Rev, "a")
	require.True(t, ok)
	assert.Equal(t, "modified", f.Status)
	assert.NotEmpty(t, f.oldOID)

	for name, c := range map[string][4]string{
		"rev": {d, "uncommitted", "0000", "a"}, "scope": {d, "base", st.Rev, "a"},
		"root": {d + "x", "uncommitted", st.Rev, "a"}, "path": {d, "uncommitted", st.Rev, "b"},
	} {
		_, ok := m.lookup(c[0], c[1], c[2], c[3])
		assert.False(t, ok, name)
	}

	// a newer status of the same (root, scope) replaces the older one
	gitIn(t, d, "add", "-A")
	gitIn(t, d, "commit", "-q", "-m", "y")
	write(t, d, "b", "1\n")
	st2, err := m.runStatus(d, "uncommitted")
	require.NoError(t, err)
	_, ok = m.lookup(d, "uncommitted", st.Rev, "a")
	assert.False(t, ok, "the first status is gone")
	_, ok = m.lookup(d, "uncommitted", st2.Rev, "b")
	assert.True(t, ok)

	// a failed status leaves what was remembered
	m.r = fakeGit(t, "exit 5")
	_, err = m.runStatus(d, "uncommitted")
	require.Error(t, err)
	_, ok = m.lookup(d, "uncommitted", st2.Rev, "b")
	assert.True(t, ok)
}

func TestLookup_KeepsSixteenAndDropsTheOldest(t *testing.T) {
	m := New()
	for i := range maxSnaps + 1 {
		m.remember(snapshot{root: fmt.Sprint("/r", i), scope: "uncommitted", rev: "r", files: map[string]file{"p": {Path: "p"}}})
	}
	_, ok := m.lookup("/r0", "uncommitted", "r", "p")
	assert.False(t, ok)
	_, ok = m.lookup("/r1", "uncommitted", "r", "p")
	assert.True(t, ok)
}
