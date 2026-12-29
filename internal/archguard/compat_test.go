package archguard

import (
	"bytes"
	"cmp"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

var (
	// \b is ASCII, so Chinese text right against the word still counts.
	compatWord = regexp.MustCompile(`\bCOMPAT\b`)
	compatTag  = regexp.MustCompile(`^COMPAT\(([a-z0-9]+(?:-[a-z0-9]+)*)\) revisit:(\S+)(.*)`)
)

// compatReport lists every COMPAT tag, oldest revisit date first, and the ones that are not in the form of spec §5.7.
func compatReport(files []sourceFile, today string) (list, red []string) {
	type tag struct {
		date, name, path string
		line             int
		until            string
	}
	var tags []tag
	for _, f := range files {
		// This package holds examples of the form, wrong ones included.
		if strings.HasPrefix(f.path, "internal/archguard/") || !bytes.Contains(f.data, []byte("COMPAT")) {
			continue
		}
		for i, line := range strings.Split(string(f.data), "\n") {
			locs := compatWord.FindAllStringIndex(line, -1)
			for n, loc := range locs {
				end := len(line)
				if n+1 < len(locs) {
					end = locs[n+1][0]
				}
				text, _, _ := strings.Cut(line[loc[0]:end], "*/")
				if m := compatTag.FindStringSubmatch(text); m != nil {
					_, err := time.Parse(time.DateOnly, m[2])
					if until := strings.TrimSpace(m[3]); err == nil && until != "" {
						tags = append(tags, tag{m[2], m[1], f.path, i + 1, until})
						continue
					}
				}
				red = append(red, fmt.Sprintf("COMPAT 標籤格式不對：%s:%d\n  寫成：COMPAT(<名字>) revisit:YYYY-MM-DD <什麼時候可以刪>\n  名字只能用小寫英文、數字與連字號，日期要存在，三項都不能省。", f.path, i+1))
			}
		}
	}
	slices.SortStableFunc(tags, func(a, b tag) int {
		return cmp.Or(cmp.Compare(a.date, b.date), cmp.Compare(a.name, b.name), cmp.Compare(a.path, b.path), cmp.Compare(a.line, b.line))
	})
	for _, t := range tags {
		expired := ""
		if t.date < today {
			expired = "已過期 "
		}
		list = append(list, fmt.Sprintf("%s%s  %s  %s:%d  %s", expired, t.date, t.name, t.path, t.line, t.until))
	}
	return list, red
}

// TestCompatReport checks this repository's tags and logs the list. An expired tag is not red.
func TestCompatReport(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	files, err := scan(root)
	if err != nil {
		t.Fatal(err)
	}
	list, red := compatReport(files, time.Now().Format(time.DateOnly))
	// One subtest per message: pdx test shows only the first three lines of a failed test.
	for i, msg := range red {
		t.Run(strconv.Itoa(i+1), func(t *testing.T) { t.Error(msg) })
	}
	for _, line := range list {
		t.Log(line)
	}
	if len(list) == 0 {
		t.Log("沒有 COMPAT 標籤")
	}
}
