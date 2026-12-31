package nexcallers

import (
	"context"
	"strings"
	"testing"

	"github.com/wake/purdex/internal/devices"
)

func TestTokenShape(t *testing.T) {
	tok, err := NewToken()
	if err != nil {
		t.Fatal(err)
	}
	if !IsToken(tok) || len(tok) != len(TokenPrefix)+64 {
		t.Fatalf("a fresh token of %d bytes is not a token", len(tok))
	}
	if other, _ := NewToken(); other == tok {
		t.Error("two tokens are the same")
	}
	hex64 := strings.Repeat("0a", 32)
	for name, s := range map[string]string{
		"upper case": TokenPrefix + strings.Repeat("0A", 32), "one short": TokenPrefix + hex64[1:], "one long": TokenPrefix + hex64 + "0",
		"trailing newline": TokenPrefix + hex64 + "\n", "a device's": "pdxd_" + hex64, "no prefix": hex64, "empty": "",
	} {
		if IsToken(s) {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestIDShape(t *testing.T) {
	id, err := NewID()
	if err != nil {
		t.Fatal(err)
	}
	if !ValidID(id) {
		t.Fatalf("a fresh id %q is not valid", id)
	}
	for _, s := range []string{"", "nc_", "d_0123456789ab", "nc_0123456789a", "nc_0123456789abc", "nc_0123456789AB", "nc_0123456789ab\n"} {
		if ValidID(s) {
			t.Errorf("%q: accepted", s)
		}
	}
}

func TestPrincipalContext(t *testing.T) {
	want := Principal{ID: "nc_0123456789ab", Name: "chat"}
	ctx := WithPrincipal(context.Background(), want)
	if got, ok := PrincipalFrom(ctx); !ok || got != want {
		t.Errorf("principal = %+v %v", got, ok)
	}
	if devices.IsAdmin(ctx) {
		t.Error("a caller is an admin")
	}
	if _, ok := devices.PrincipalFrom(ctx); ok {
		t.Error("a caller is a device")
	}
	if _, ok := PrincipalFrom(context.Background()); ok {
		t.Error("an empty context has a caller")
	}
}
