package control

import "testing"

func TestVersionGate(t *testing.T) {
	cases := []struct {
		in      string
		connect bool
	}{
		{"tmux 3.6a", true},
		{"tmux 3.7c\n", true},
		{"tmux 3.2", true},
		{"tmux next-3.8", true},
		{"tmux master", false},
		{"tmux 3.1c", false},
		{"tmux 10.0", true},
		{"", false},
	}
	for _, c := range cases {
		if got := versionGate(c.in); got != c.connect {
			t.Errorf("versionGate(%q) = %v; want %v", c.in, got, c.connect)
		}
	}
}

func TestNoServerStderr(t *testing.T) {
	for in, want := range map[string]bool{
		"no server running on /tmp/tmux-501/default":                      true,
		"error connecting to /tmp/tmux-501/x (No such file or directory)": true,
		"error connecting to /tmp/x (Permission denied)":                  false,
		"can't find session: pdx-control":                                 false,
		"":                                                                false,
	} {
		if got := noServerStderr(in); got != want {
			t.Errorf("noServerStderr(%q) = %v, want %v", in, got, want)
		}
	}
	if DedicatedSession() != "pdx-control" {
		t.Fatal("DedicatedSession")
	}
}
