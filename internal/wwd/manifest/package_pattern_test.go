package manifest

import (
	"regexp"
	"strings"
	"testing"
)

// The whole tree is a package pattern, and it is the only thing taken beyond what was: a worker builds a command line from what passes
// here. Every string of up to five characters of the alphabet is tried against the rule as it was written before ./... .
func TestTheWholeTreeIsTheOnlyPatternTakenBeyondTheFirstRule(t *testing.T) {
	first := regexp.MustCompile(`^(\./)?([A-Za-z0-9_][A-Za-z0-9_./@+-]*)?$`)
	taken := func(p string) bool {
		return p != "" && first.MatchString(p) && !strings.Contains("/"+p+"/", "/../")
	}
	const alphabet = "a./-; "
	var beyond []string
	var try func(p string)
	try = func(p string) {
		if got := CheckPackage(p) == nil; got != taken(p) {
			beyond = append(beyond, p)
		}
		if len(p) < 5 {
			for _, c := range alphabet {
				try(p + string(c))
			}
		}
	}
	try("")
	if len(beyond) != 1 || beyond[0] != "./..." {
		t.Errorf("judged otherwise than before: %q, want only ./...", beyond)
	}
	for _, p := range []string{"..", "../x", "./..", "./../x", "./.../../x", "./.../..", "...", "/...", "/abs/...", "./.../x", "./....", "././...", "./... ", " ./...",
		"./...\n", "./...;x", "./...|x", "./...&x", "./...$(x)", "./...`x`", "./...\x00", "-exec=x", "./-x", "./...-x"} {
		if CheckPackage(p) == nil {
			t.Errorf("%q is taken", p)
		}
	}
}
