package cxnorm

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/wake/purdex/internal/convmodel"
)

type rawChange struct {
	Type     string `json:"type"`
	Content  string `json:"content"`      // add, delete
	Diff     string `json:"unified_diff"` // update, without file headers
	MovePath string `json:"move_path"`
}

type fileChanged struct {
	path, show string // the key of the change table, and the path shown
	rawChange
}

// lineEnds puts a "\n" after each lone "\r": Codex counts one as a line end,
// and everything here cuts at "\n".
var lineEnds = strings.NewReplacer("\r\n", "\r\n", "\r", "\r\n")

// fileChange converts a FileChange item. stdout only lists the paths again, so
// it is not read.
func (n *Normalizer) fileChange(s *convmodel.Step, item json.RawMessage) {
	var c struct {
		Changes map[string]json.RawMessage `json:"changes"`
		Stderr  string                     `json:"stderr"`
	}
	decode(item, &c)
	s.Kind, s.Tool = convmodel.StepEdit, "apply_patch"

	var files []fileChanged
	shown, clash := map[string]bool{}, false
	for _, p := range slices.Sorted(maps.Keys(c.Changes)) {
		f := fileChanged{path: p, show: p}
		decode(c.Changes[p], &f.rawChange)
		if p == "" || len(p) > convmodel.MaxInputString || len(f.MovePath) > convmodel.MaxInputString {
			n.skip("file_change:path")
			continue
		}
		if f.Type != "add" && f.Type != "delete" && f.Type != "update" {
			n.skipDyn("file_change:" + f.Type)
			continue
		}
		f.Content, f.Diff = lineEnds.Replace(f.Content), lineEnds.Replace(f.Diff)
		if f.MovePath == p {
			f.MovePath = ""
		}
		f.show = cmp.Or(f.MovePath, p)
		clash = clash || shown[f.show]
		shown[f.show] = true
		files = append(files, f)
	}
	// One clash sends every rename back to its old path: a partial retreat can
	// clash again (a→b, b→c, and c edited), while the keys never repeat.
	if clash {
		for i := range files {
			files[i].show = files[i].path
		}
	}
	slices.SortFunc(files, func(a, b fileChanged) int { return strings.Compare(a.show, b.show) })

	in := []map[string]string{}
	for _, f := range files {
		m := map[string]string{"path": f.path, "type": f.Type}
		if f.MovePath != "" {
			m["move_path"] = f.MovePath
		}
		in = append(in, m)
	}
	s.Input = convmodel.MarshalNoEscape(map[string]any{"changes": in})
	switch {
	case len(files) == 1:
		s.Summary = files[0].show
	case len(files) > 1:
		s.Summary = fmt.Sprintf("%d files", len(files))
	}
	if s.Status == convmodel.StepFailed || s.Status == convmodel.StepDenied {
		setOutput(s, c.Stderr, nil, convmodel.KeepHead)
	}

	if len(files) > convmodel.MaxStepDiffs {
		s.OmittedDiffs = len(files) - convmodel.MaxStepDiffs
		files = files[:convmodel.MaxStepDiffs]
	}
	// The line cap is shared by the files kept, the shortest served first, so
	// that one large file does not leave the others empty.
	total, order := make([]int, len(files)), make([]int, len(files))
	for i, f := range files {
		_, total[i] = f.diff(0)
		order[i] = i
	}
	slices.SortStableFunc(order, func(a, b int) int { return cmp.Compare(total[a], total[b]) })
	diffs, room := make([]convmodel.Diff, len(files)), convmodel.MaxDiffLines
	for _, i := range order {
		take := min(total[i], room)
		room -= take
		diffs[i], _ = files[i].diff(take)
	}
	switch {
	case len(diffs) == 1:
		s.Diff = &diffs[0]
	case len(diffs) > 1:
		s.Diffs = diffs
	}
}

// diff is the file's diff with at most room hunk lines, and how many it has in
// all. Added and Removed count the whole change.
func (f fileChanged) diff(room int) (d convmodel.Diff, total int) {
	d = convmodel.Diff{Path: f.show, Exact: true}
	switch f.Type {
	case "update":
		total = unifiedDiff(&d, f.Diff, room)
	case "add":
		var kept []string
		total, kept = convmodel.ScanLines(f.Content, "+", room)
		d.Created, d.Added = true, total
		if len(kept) > 0 {
			d.Hunks = []convmodel.Hunk{{NewStart: 1, NewLines: total, Lines: kept}}
		}
	case "delete":
		var kept []string
		total, kept = convmodel.ScanLines(f.Content, "-", room)
		d.Removed = total
		if len(kept) > 0 {
			d.Hunks = []convmodel.Hunk{{OldStart: 1, OldLines: total, Lines: kept}}
		}
	}
	d.Truncated = total > room
	return d, total
}

// unifiedDiff adds the hunks of text to d. Lines before the first header, or
// after one that cannot be read, are skipped.
func unifiedDiff(d *convmodel.Diff, text string, room int) (total int) {
	var h convmodel.Hunk
	in := false
	flush := func() {
		if len(h.Lines) > 0 {
			d.Hunks = append(d.Hunks, h)
		}
	}
	for rest := text; rest != ""; {
		var line string
		line, rest, _ = strings.Cut(rest, "\n")
		if strings.HasPrefix(line, "@@") {
			flush()
			h, in = hunkHeader(line)
			continue
		}
		if !in {
			continue
		}
		context := line == "" || !strings.ContainsRune(` +-\`, rune(line[0]))
		if !context && line[0] == '+' {
			d.Added++
		} else if !context && line[0] == '-' {
			d.Removed++
		}
		if total++; total > room {
			continue
		}
		if context {
			line = " " + line
		}
		line, _ = convmodel.CapText(line, convmodel.MaxDiffLine)
		h.Lines = append(h.Lines, strings.Clone(line)) // not a view into the whole diff
	}
	flush()
	return total
}

var hunkLine = regexp.MustCompile(`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`)

func hunkHeader(line string) (convmodel.Hunk, bool) {
	m := hunkLine.FindStringSubmatch(line)
	if m == nil {
		return convmodel.Hunk{}, false
	}
	var v [4]int
	for i, s := range m[1:] {
		v[i] = 1 // an omitted line count
		if s != "" {
			var err error
			if v[i], err = strconv.Atoi(s); err != nil {
				return convmodel.Hunk{}, false
			}
		}
	}
	return convmodel.Hunk{OldStart: v[0], OldLines: v[1], NewStart: v[2], NewLines: v[3]}, true
}
