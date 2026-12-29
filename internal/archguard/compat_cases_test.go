package archguard

import (
	"slices"
	"strings"
	"testing"
)

func TestCompatTags(t *testing.T) {
	// Fed in the reverse of the expected order.
	list, red := compatReport([]sourceFile{
		tsFile("spa/src/z.tsx", "{/* COMPAT(b2) revisit:2027-02-01 when x is gone */}"),
		tsFile("spa/src/y.ts", "/* COMPAT(b2) revisit:2027-02-01 when x is gone */"),
		tsFile("spa/src/d.ts", "這是COMPAT(b4) revisit:2027-02-01 緊貼中文"),
		tsFile("spa/src/c.ts", "/* COMPAT(b3) revisit:2027-02-01 when y is gone */ doWork()"),
		tsFile("internal/a/x_test.go", "// COMPAT(t1) revisit:2027-01-16 測試檔\n"+
			"// COMPAT(two-a) revisit:2027-01-15 first COMPAT(two-b) revisit:2027-01-15 second\n"+
			"// FOO_COMPAT COMPAT_FOO compat(x) COMPATIBLE"),
		tsFile("internal/a/b.go", "// COMPAT(same) revisit:2027-01-15 乙"),
		tsFile("internal/a/a.go", "\n// COMPAT(same) revisit:2027-01-15 甲\r\n"),
		tsFile("cmd/a.go", "// COMPAT(old-relay) revisit:2027-01-14 刪除條件"),
		tsFile("internal/archguard/x_test.go", "COMPAT: x\n// COMPAT(x) revisit:2027-01-01 y"),
	}, "2027-01-15")
	want := []string{
		"已過期 2027-01-14  old-relay  cmd/a.go:1  刪除條件",
		"2027-01-15  same  internal/a/a.go:2  甲",
		"2027-01-15  same  internal/a/b.go:1  乙",
		"2027-01-15  two-a  internal/a/x_test.go:2  first",
		"2027-01-15  two-b  internal/a/x_test.go:2  second",
		"2027-01-16  t1  internal/a/x_test.go:1  測試檔",
		"2027-02-01  b2  spa/src/y.ts:1  when x is gone",
		"2027-02-01  b2  spa/src/z.tsx:1  when x is gone",
		"2027-02-01  b3  spa/src/c.ts:1  when y is gone",
		"2027-02-01  b4  spa/src/d.ts:1  緊貼中文",
	}
	if !slices.Equal(list, want) || len(red) != 0 {
		t.Errorf("list:\n%s\nwant:\n%s\nred = %q", strings.Join(list, "\n"), strings.Join(want, "\n"), red)
	}
}

func TestCompatMalformed(t *testing.T) {
	for _, body := range []string{
		`COMPAT: x`, `COMPAT(x)`, `COMPAT() revisit:2027-01-01 y`, `COMPAT(Old) revisit:2027-01-01 y`,
		`COMPAT(a-) revisit:2027-01-01 y`, `COMPAT(x) 2027-01-01 y`, `COMPAT(x) revisit:2027-1-1 y`,
		`COMPAT(x) revisit:2027-02-30 y`, `COMPAT(x) revisit:2027-01-01`, `/* COMPAT(x) revisit:2027-01-01 */`,
		`{/* COMPAT(x) revisit:2027-01-01 */ }`, `/* COMPAT(x) revisit:2027-01-01 */ doWork()`,
		"// COMPAT(x) revisit:2027-01-01\n// y", `COMPAT (x) revisit:2027-01-01 y`,
	} {
		t.Run(body, func(t *testing.T) {
			list, red := compatReport([]sourceFile{tsFile("internal/archguardx/a.go", "\n"+body)}, "2027-01-15")
			if len(list) != 0 || len(red) != 1 {
				t.Fatalf("list = %q, red = %q, want one red only", list, red)
			}
			wantMsgs(t, "red", red, "internal/archguardx/a.go:2\n", "COMPAT(<名字>) revisit:YYYY-MM-DD")
		})
	}
	for body, want := range map[string]string{
		`COMPAT(a) revisit:2027-01-01 y COMPAT(b)`:                    "2027-01-01  a  a.go:1  y",
		`COMPAT(a) revisit:2027-01-01 COMPAT(b) revisit:2027-01-02 y`: "2027-01-02  b  a.go:1  y",
	} {
		list, red := compatReport([]sourceFile{tsFile("a.go", body)}, "2027-01-01")
		if !slices.Equal(list, []string{want}) || len(red) != 1 {
			t.Errorf("%s: list = %q, red = %q, want %q and one red", body, list, red, want)
		}
	}
}
