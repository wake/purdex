package quota

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
)

const maxClientFile = 32 << 20

var (
	clientIDRe     = regexp.MustCompile(`OAUTH_CLIENT_ID\s*=\s*['"]([^'"]+)['"]`)
	clientSecretRe = regexp.MustCompile(`OAUTH_CLIENT_SECRET\s*=\s*['"]([^'"]+)['"]`)
)

// geminiCandidates lists where the gemini executable may be. The daemon's PATH lacks nvm and often Homebrew, so the usual places are tried too.
func geminiCandidates(home string) []string {
	var out []string
	if p, err := exec.LookPath("gemini"); err == nil {
		out = append(out, p)
	}
	out = append(out, "/opt/homebrew/bin/gemini", "/usr/local/bin/gemini", filepath.Join(home, ".local", "bin", "gemini"))
	nvm, _ := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin", "gemini"))
	return append(out, nvm...)
}

// geminiClientFrom reads the OAuth client out of an installed Gemini CLI. Files are only read, nothing is run. The client is the same in every install
// and is no one's secret, but it is still kept out of logs and errors.
func geminiClientFrom(binaries []string) (id, secret string, ok bool) {
	for _, bin := range binaries {
		real, err := filepath.EvalSymlinks(bin)
		if err != nil {
			continue
		}
		pkg := geminiPackage(filepath.Dir(real))
		if pkg == "" {
			continue
		}
		files := []string{
			filepath.Join(pkg, "node_modules", "@google", "gemini-cli-core", "dist", "src", "code_assist", "oauth2.js"),
			filepath.Join(pkg, "..", "gemini-cli-core", "dist", "src", "code_assist", "oauth2.js"),
		}
		bundle, _ := filepath.Glob(filepath.Join(pkg, "bundle", "*.js"))
		for _, f := range append(files, bundle...) {
			if id, secret, ok := clientIn(f); ok {
				return id, secret, true
			}
		}
	}
	return "", "", false
}

// geminiPackage walks up at most 8 directories to the one whose package.json is @google/gemini-cli.
func geminiPackage(dir string) string {
	for i := 0; i < 8; i++ {
		var p struct{ Name string }
		if b, err := os.ReadFile(filepath.Join(dir, "package.json")); err == nil && json.Unmarshal(b, &p) == nil && p.Name == "@google/gemini-cli" {
			return dir
		}
		dir = filepath.Dir(dir)
	}
	return ""
}

func clientIn(path string) (id, secret string, ok bool) {
	if st, err := os.Stat(path); err != nil || !st.Mode().IsRegular() || st.Size() > maxClientFile {
		return "", "", false
	}
	b, err := os.ReadFile(path)
	if err != nil || !bytes.Contains(b, []byte("OAUTH_CLIENT_ID")) {
		return "", "", false
	}
	i, s := clientIDRe.FindSubmatch(b), clientSecretRe.FindSubmatch(b)
	if i == nil || s == nil {
		return "", "", false
	}
	return string(i[1]), string(s[1]), true
}
