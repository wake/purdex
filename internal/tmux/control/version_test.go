package control

import "testing"

func TestVersionGate(t *testing.T) {
	cases := []struct {
		in                string
		connect, noDetach bool
	}{
		{"tmux 3.6a", true, true},
		{"tmux 3.7c\n", true, true},
		{"tmux 3.2", true, false},
		{"tmux next-3.8", true, true},
		{"tmux master", false, false},
		{"tmux 3.1c", false, false},
		{"tmux 10.0", true, true},
		{"", false, false},
	}
	for _, c := range cases {
		connect, noDetach := versionGate(c.in)
		if connect != c.connect || noDetach != c.noDetach {
			t.Errorf("versionGate(%q) = %v,%v; want %v,%v", c.in, connect, noDetach, c.connect, c.noDetach)
		}
	}
}
