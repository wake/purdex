package archguard

import (
	"slices"
	"testing"
)

func TestVagueNames(t *testing.T) {
	var files []sourceFile
	for _, p := range []string{
		"internal/a/helpers.go", "internal/a/x_util.go", "spa/src/url-utils.ts", "spa/src/hostUtils.ts",
		"spa/src/URLUtils.ts", "spa/src/a.misc.ts", "electron/misc.ts",
		"spa/src/lib/utils/a.ts", "spa/src/lib/utils/b.ts", "internal/utils/helpers.go",
		// not counted
		"internal/proxyhelper/a.go", "spa/src/utility.ts", "spa/src/helpful.ts", "spa/src/utils2d.ts",
		"internal/a/helpers_test.go", "spa/src/a.test-helpers.ts", "internal/atest/helpers.go",
		"spa/src/__fixtures__/utils/a.ts", "spa/src/lib/test-utils.ts",
	} {
		files = append(files, sourceFile{path: p})
	}
	wantCounts(t, vagueNames, files, map[string]int{
		"internal/a/helpers.go": 1, "internal/a/x_util.go": 1, "spa/src/url-utils.ts": 1, "spa/src/hostUtils.ts": 1,
		"spa/src/URLUtils.ts": 1, "spa/src/a.misc.ts": 1, "electron/misc.ts": 1,
		"spa/src/lib/utils": 1, "internal/utils": 1, "internal/utils/helpers.go": 1,
	})
}

func TestVagueNamesRegistered(t *testing.T) {
	i := slices.IndexFunc(rules, func(r rule) bool { return r.name == "vague-names" })
	if i < 0 {
		t.Fatal("vague-names is not registered")
	}
	root := fakeRepo(t, nil)
	writeFile(t, root, "internal/x/helpers.go", "package x\n")
	writeFile(t, root, baselinePath(rules[i].name), "")
	rep := runGuard(root, rules[i:i+1], false, false)
	if len(rep.red) != 1 {
		t.Fatalf("red = %q, want 1", rep.red)
	}
	wantMsgs(t, "red", rep.red, "vague-names", "internal/x/helpers.go")
}
