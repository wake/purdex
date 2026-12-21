package quota

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"syscall"
)

const (
	maxClientFile  = 32 << 20
	maxPackageFile = 1 << 20
)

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
		if b, ok := readRegular(filepath.Join(dir, "package.json"), maxPackageFile); ok && json.Unmarshal(b, &p) == nil && p.Name == "@google/gemini-cli" {
			return dir
		}
		dir = filepath.Dir(dir)
	}
	return ""
}

func clientIn(path string) (id, secret string, ok bool) {
	b, ok := readRegular(path, maxClientFile)
	if !ok || !bytes.Contains(b, []byte("OAUTH_CLIENT_ID")) {
		return "", "", false
	}
	id, secret = only(clientIDRe, b), only(clientSecretRe, b)
	return id, secret, id != "" && secret != ""
}

// only is the value every match in the file agrees on, "" when there is none or they differ: a file that holds two clients has no way
// to say which secret goes with which id.
func only(re *regexp.Regexp, b []byte) string {
	v := ""
	for _, m := range re.FindAllSubmatch(b, -1) {
		if v != "" && v != string(m[1]) {
			return ""
		}
		v = string(m[1])
	}
	return v
}

// readRegular reads a regular file of at most max bytes. The file is opened once and the open file is asked what it is, without waiting
// on a pipe: these paths come from walking a tree the daemon does not own.
func readRegular(path string, max int64) ([]byte, bool) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() || st.Size() > max {
		return nil, false
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	return b, err == nil && int64(len(b)) <= max
}
