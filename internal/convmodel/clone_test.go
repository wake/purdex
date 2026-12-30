package convmodel

import (
	"reflect"
	"testing"
)

func TestCloneTurnDiffs(t *testing.T) {
	turn := func() Turn {
		return Turn{Items: []Item{{Type: ItemStep, Step: &Step{Diffs: []Diff{
			{Path: "a", Hunks: []Hunk{{OldStart: 1, Lines: []string{"-x", "+y"}}}},
			{Path: "b", Hunks: []Hunk{}},
			{Path: "c"},
		}}}}}
	}
	orig := turn()
	c := CloneTurn(orig)
	if !reflect.DeepEqual(c, turn()) {
		t.Fatalf("copy differs: %+v", c.Items[0].Step.Diffs)
	}
	d := c.Items[0].Step.Diffs
	d[0].Hunks[0].Lines[0] = "changed"
	d[0].Hunks[0].OldStart = 9
	d[1].Path = "changed"
	if !reflect.DeepEqual(orig, turn()) {
		t.Errorf("original moved: %+v", orig.Items[0].Step.Diffs)
	}
	if got := CloneTurn(Turn{Items: []Item{{Type: ItemStep, Step: &Step{}}}}); got.Items[0].Step.Diffs != nil {
		t.Errorf("nil diffs became %#v", got.Items[0].Step.Diffs)
	}
}
