package plugin

import (
	"io/fs"
	"regexp"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/slashcmds"
)

var (
	// any spelling of the call: a space before the parenthesis, ?. or ['register'] too
	commandRegister = regexp.MustCompile(`\bcommand\b[\s.?\['"]*\bregister\b`)
	namedRegister   = regexp.MustCompile(`\$\.command\.register\(\{\s*name:\s*'([^']+)'`)
)

// Every command the mod registers acts as the person's own act; a new one must be decided here (block it in
// slashcmds.PersonOnly, or say why not). It lives here because a change to the mod runs this package's tests.
func TestRegisteredCommandsArePersonOnly(t *testing.T) {
	found := 0
	err := fs.WalkDir(Files(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".js") {
			return err
		}
		src, err := fs.ReadFile(Files(), p)
		if err != nil {
			return err
		}
		ms := namedRegister.FindAllStringSubmatch(string(src), -1)
		if calls := len(commandRegister.FindAllString(string(src), -1)); calls != len(ms) {
			t.Errorf("%s: %d mentions of command.register, %d with a literal name this test can read", p, calls, len(ms))
		}
		for _, m := range ms {
			found++
			if !slashcmds.PersonOnly("/" + m[1]) {
				t.Errorf("%s registers /%s, which the input box would let through", p, m[1])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if found == 0 {
		t.Fatal("no registered command found: the scan is broken")
	}
}

func TestCommandRegisterSpellings(t *testing.T) {
	for _, s := range []string{"$.command.register({", "$.command.register ({", "$.command . register(", "$.command?.register(", "$.command['register']("} {
		if !commandRegister.MatchString(s) {
			t.Errorf("%q is not seen", s)
		}
	}
}
