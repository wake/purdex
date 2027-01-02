package redact

import "testing"

// Every value here is made up.
func TestText(t *testing.T) {
	for name, c := range map[string]struct{ in, want string }{
		"user and password": {"fatal: unable to access 'https://fakeuser:fake-do-not-leak@example.invalid/x.git/': 403", "fatal: unable to access 'https://[redacted]@example.invalid/x.git/': 403"},
		"user alone":        {"https://fake-do-not-leak@example.invalid/x.git", "https://[redacted]@example.invalid/x.git"},
		"another scheme":    {"ssh://git:fake-do-not-leak@example.invalid/x", "ssh://git:[redacted]@example.invalid/x"},
		"no user":           {"redis://:fake-do-not-leak@example.invalid:6379", "redis://:[redacted]@example.invalid:6379"},
		"upper case":        {"HTTPS://u:fake-do-not-leak@example.invalid", "HTTPS://[redacted]@example.invalid"},
		"an @ inside":       {"https://u:fake@do-not-leak@example.invalid/x", "https://[redacted]@example.invalid/x"},
		"a ? and # inside":  {"https://u:fake?do#not-leak@example.invalid/x", "https://[redacted]@example.invalid/x"},
		"two in a line":     {"https://u:fake-a@a.invalid/x and https://u:fake-b@b.invalid/y", "https://[redacted]@a.invalid/x and https://[redacted]@b.invalid/y"},
		"what String takes": {"Authorization: Bearer fake-do-not-leak", "Authorization: [redacted]"},
		"ssh's user":        {"ssh://git@example.invalid/x", "ssh://git@example.invalid/x"},
		"a module version":  {"reading https://proxy.invalid/example.com/m/@v/v1.0.0.zip: 404 Not Found", "reading https://proxy.invalid/example.com/m/@v/v1.0.0.zip: 404 Not Found"},
		"scp form":          {"git@example.invalid: Permission denied (publickey).", "git@example.invalid: Permission denied (publickey)."},
	} {
		got := Text(c.in)
		if got != c.want {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
		if again := Text(got); again != got {
			t.Errorf("%s: a second pass changed %q to %q", name, got, again)
		}
	}
}
