package control

import (
	"regexp"
	"strconv"
)

var versionRe = regexp.MustCompile(`^tmux (?:next-)?(\d+)\.(\d+)`)

// versionGate reads `tmux -V` output: connect needs >= 3.2.
// Anything unparseable (master, empty) is not connectable.
func versionGate(out string) bool {
	m := versionRe.FindStringSubmatch(out)
	if m == nil {
		return false
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	v := maj*1000 + min
	return v >= 3002
}
