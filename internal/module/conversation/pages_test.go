package conversation

import (
	"errors"
	"strconv"
	"testing"
)

func TestPageCursor_RoundTrip(t *testing.T) {
	for _, c := range [][2]int{{0, 0}, {412, 7}, {1<<31 - 1, 1<<32 - 1}} {
		ep, turn, pos, err := parsePage(encodePage("abc123", c[0], c[1]))
		if err != nil || ep != "abc123" || turn != c[0] || pos != c[1] {
			t.Fatalf("%v: got %q %d %d %v", c, ep, turn, pos, err)
		}
	}
}

func TestPageCursor_Bad(t *testing.T) {
	tooBigTurn := "abc:" + strconv.FormatUint(uint64(1)<<63, 10)
	for _, s := range []string{"", "nocolon", "abc:", ":5", "abc:x", "ABC:5", tooBigTurn} {
		if _, _, _, err := parsePage(s); !errors.Is(err, errBadCursor) {
			t.Errorf("%q: err %v, want errBadCursor", s, err)
		}
	}
}

func TestOlder(t *testing.T) {
	cases := []struct {
		mt, mp, t, p int
		want         bool
	}{
		{1, 9, 2, 0, true},  // an earlier turn wins whatever the position
		{3, 0, 2, 9, false}, // a later turn is never older
		{2, 1, 2, 2, true},  // same turn: earlier position
		{2, 3, 2, 2, false}, // same turn: later position
		{2, 2, 2, 2, false}, // the same message is not older than itself
	}
	for _, c := range cases {
		if got := older(c.mt, c.mp, c.t, c.p); got != c.want {
			t.Errorf("older(%d,%d, %d,%d) = %v, want %v", c.mt, c.mp, c.t, c.p, got, c.want)
		}
	}
}
