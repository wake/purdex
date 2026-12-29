package peers

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"testing"

	ipeers "github.com/wake/purdex/internal/peers"
)

const fakeOutboundToken = "pdxp_deadbeefdeadbeefdeadbeefdeadbeef"

// walkStrings calls fn with every string reachable from v and its path. With fill it first gives every nil pointer a value and
// every slice two elements, so no field can hide behind an empty parent. A kind it does not know fails the test: a new field
// must never be skipped in silence.
func walkStrings(t *testing.T, v reflect.Value, path string, fill bool, fn func(path string, s reflect.Value)) {
	t.Helper()
	switch v.Kind() {
	case reflect.String:
		fn(path, v)
	case reflect.Bool, reflect.Int, reflect.Int64, reflect.Float64:
	case reflect.Struct:
		for i := range v.NumField() {
			name := v.Type().Field(i).Name
			if path != "" {
				name = path + "." + name
			}
			walkStrings(t, v.Field(i), name, fill, fn)
		}
	case reflect.Pointer:
		if fill {
			v.Set(reflect.New(v.Type().Elem()))
		}
		if !v.IsNil() {
			walkStrings(t, v.Elem(), path, fill, fn)
		}
	case reflect.Slice:
		if fill {
			v.Set(reflect.MakeSlice(v.Type(), 2, 2))
		}
		for i := range v.Len() {
			walkStrings(t, v.Index(i), fmt.Sprintf("%s[%d]", path, i), fill, fn)
		}
	default:
		t.Fatalf("%s: kind %s is not handled here: teach walkStrings and redactRecord about it", path, v.Kind())
	}
}

// filledRecord is a PeerRecord whose every string carries the token, and the paths of those strings.
func filledRecord(t *testing.T) (ipeers.PeerRecord, []string) {
	t.Helper()
	var rec ipeers.PeerRecord
	var paths []string
	walkStrings(t, reflect.ValueOf(&rec).Elem(), "", true, func(path string, s reflect.Value) {
		s.SetString("a-" + fakeOutboundToken + "-b")
		paths = append(paths, path)
	})
	return rec, paths
}

// Every string a peer row carries is the peer's own text (#1152, #4363): a field added to PeerRecord and not to redactRecord is
// red here.
func TestRedactRecord_EveryStringField(t *testing.T) {
	rec, filled := filledRecord(t)
	for _, want := range []string{"Host", "PreviousRefs[1]", "Agent.Version", "Agent.Context.Effort"} {
		if !slices.Contains(filled, want) {
			t.Fatalf("the walk never reached %s: %v", want, filled)
		}
	}

	redactRecord(&rec, fakeOutboundToken)

	var seen []string
	walkStrings(t, reflect.ValueOf(&rec).Elem(), "", false, func(path string, s reflect.Value) {
		seen = append(seen, path)
		if got := s.String(); got != "a-[redacted]-b" {
			t.Errorf("%s = %q, want the token redacted and the rest kept", path, got)
		}
	})
	if !slices.Equal(seen, filled) {
		t.Errorf("strings after redaction = %v, want the same ones as before: %v", seen, filled)
	}
}

// The row is a copy that shares its slice and pointers with whoever else holds it: those are replaced, never written through.
func TestRedactRecord_LeavesTheCallersDataAlone(t *testing.T) {
	orig, _ := filledRecord(t)
	before, err := json.Marshal(orig)
	if err != nil {
		t.Fatal(err)
	}
	row := orig
	redactRecord(&row, fakeOutboundToken)
	after, err := json.Marshal(orig)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatalf("the original changed:\n before %s\n after  %s", before, after)
	}
}

func TestRedactRecord_NilPartsStayNil(t *testing.T) {
	var rec ipeers.PeerRecord
	redactRecord(&rec, fakeOutboundToken)
	if rec.PreviousRefs != nil || rec.Agent != nil {
		t.Fatalf("rec = %+v, want no lineage and no agent", rec)
	}
	rec.Agent = &ipeers.AgentInfo{Type: "cc"}
	redactRecord(&rec, fakeOutboundToken)
	if rec.Agent.Context != nil {
		t.Fatalf("context = %+v, want none", rec.Agent.Context)
	}
}
