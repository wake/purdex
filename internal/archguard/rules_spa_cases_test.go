package archguard

import (
	"slices"
	"strings"
	"testing"
)

func tsFile(path, body string) sourceFile { return sourceFile{path, []byte(body)} }

func TestSpaBareFetch(t *testing.T) {
	for want, bodies := range map[int][]string{
		1: {`await fetch(u)`, `fetch (u)`, "fetch\n(u)", `window.fetch(u)`, `globalThis.fetch(u)`, `self.fetch(u)`,
			`[...fetch(u)]`, `[...window.fetch(u)]`, `ok ? fetch(a) : b`, `ok ? await fetch(a) : b`, `ok ? window.fetch(a) : b`,
			`ok ? () => fetch(a) : b`, "fetch(u)\n{ refresh() }", `{ a: fetch(u) }`, "`${await fetch(u)}`", `if (await fetch(u)) {}`},
		0: {`x.fetch(u)`, `x.window.fetch(u)`, `refetch(u)`, `$fetch(u)`, `fetchAll(u)`, `const f = fetch`, `typeof fetch`,
			`function fetch(u) {}`, `const o = { async fetch(id) {} }`, `const o = { fetch(id) {} }`,
			`const o = { fetch(id): Promise<void> {} }`, `interface A { fetch(id: string): void }`,
			"interface A {\na: string\nfetch(id: string): void\n}", "interface A {\na: Promise<void>\nfetch(id: string): void\n}",
			`// fetch(u)`, `"fetch(u)"`, "`fetch(u)`"},
	} {
		for _, body := range bodies {
			counts := map[string]int{}
			if want > 0 {
				counts["spa/src/a.ts"] = want
			}
			t.Run(body, func(t *testing.T) { wantCounts(t, spaBareFetch, []sourceFile{tsFile("spa/src/a.ts", body)}, counts) })
		}
	}
	for _, p := range []string{"spa/src/a.test.ts", "spa/src/__tests__/a.ts", "electron/a.ts", "spa/src/a.go"} {
		wantCounts(t, spaBareFetch, []sourceFile{tsFile(p, "fetch(u)")}, map[string]int{})
	}
}

func TestSpaBareLocalStorage(t *testing.T) {
	wantCounts(t, spaBareLocalStorage, []sourceFile{
		tsFile("spa/src/a.ts", "localStorage.getItem(k)"),
		tsFile("spa/src/b.ts", "window.localStorage"),
		tsFile("spa/src/c.ts", "typeof localStorage"),
		tsFile("spa/src/d.ts", "localStorage.setItem(k, localStorage.getItem(j))"),
		tsFile("spa/src/e.ts", "sessionStorage; localStorageKey; myLocalStorage; _localStorage; 'localStorage' // localStorage"),
		tsFile("spa/src/lib/storage/a.ts", "localStorage"),
		tsFile("spa/src/lib/storage-backup/a.ts", "localStorage"),
	}, map[string]int{"spa/src/a.ts": 1, "spa/src/b.ts": 1, "spa/src/c.ts": 1, "spa/src/d.ts": 2, "spa/src/lib/storage-backup/a.ts": 1})
}

func TestSpaRulesUnreadable(t *testing.T) {
	for _, r := range []rule{spaBareFetch, spaBareLocalStorage} {
		_, err := r.count([]sourceFile{tsFile("spa/src/bad.ts", "fetch localStorage `")})
		if err == nil || !strings.Contains(err.Error(), "spa/src/bad.ts") {
			t.Errorf("%s: error %v, want one naming the file", r.name, err)
		}
	}
}

func TestSpaRulesRegistered(t *testing.T) {
	spa := slices.DeleteFunc(slices.Clone(rules), func(r rule) bool { return !strings.HasPrefix(r.name, "spa-") })
	if len(spa) != 2 {
		t.Fatalf("%d spa- rules registered, want 2", len(spa))
	}
	root := fakeRepo(t, nil)
	writeFile(t, root, "spa/src/a.ts", "fetch(u); localStorage.clear()\n")
	for _, r := range spa {
		writeFile(t, root, baselinePath(r.name), "")
	}
	rep := runGuard(root, spa, false, false)
	if len(rep.red) != 2 {
		t.Fatalf("red = %q, want 2", rep.red)
	}
	for i, r := range spa {
		wantMsgs(t, "red", rep.red[i:i+1], r.name, "spa/src/a.ts")
	}
}
