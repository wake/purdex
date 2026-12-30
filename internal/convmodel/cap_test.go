package convmodel

import (
	"strings"
	"testing"
	"unsafe"
)

// A cut result must not keep the whole original alive: a conversation holds it for as long as it is open.
func TestCap_CutTextIsACopy(t *testing.T) {
	s := strings.Repeat("line\n", MaxText)
	text, _ := CapText(s, 100)
	head, _ := CapOutput(s, KeepHead)
	tail, _ := CapOutput(s, KeepTail)
	lo := uintptr(unsafe.Pointer(unsafe.StringData(s)))
	for name, got := range map[string]string{"CapText": text, "CapOutput head": head, "CapOutput tail": tail} {
		if p := uintptr(unsafe.Pointer(unsafe.StringData(got))); got == "" || p >= lo && p < lo+uintptr(len(s)) {
			t.Errorf("%s: %d bytes, still inside the original", name, len(got))
		}
	}
}
