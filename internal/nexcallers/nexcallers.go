// Package nexcallers holds what the daemon's pieces share about a scoped caller of the embedded Nexen (caller token spec
// §4.1): the token's format and hash, the caller id, and the principal an authenticated request carries. It has no state
// and no dependencies; the rows are in callerdb.
package nexcallers

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
)

// TokenPrefix marks a caller token among the bearers the daemon accepts (a device's is pdxd_, a peer's pdxp_).
const TokenPrefix = "pdxn_"

var (
	tokenRe = regexp.MustCompile(`^pdxn_[0-9a-f]{64}$`)
	idRe    = regexp.MustCompile(`^nc_[0-9a-f]{12}$`)
)

// NewToken is a fresh caller token. It is shown once, at creation; only Hash(token) is ever stored.
func NewToken() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return TokenPrefix + hex.EncodeToString(b[:]), nil
}

// IsToken: exactly the shape NewToken makes. A bearer that is not this is not looked up.
func IsToken(s string) bool { return tokenRe.MatchString(s) }

// Hash is the SHA-256 of the token: what the store keeps and compares.
func Hash(token string) [32]byte { return sha256.Sum256([]byte(token)) }

// NewID is a caller id. The id is the identity, not the name: a caller made again under the same name is another caller.
func NewID() (string, error) {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "nc_" + hex.EncodeToString(b[:]), nil
}

// ValidID reports whether s has the shape of a caller id.
func ValidID(s string) bool { return idRe.MatchString(s) }

// Principal is who a caller-authenticated request is.
type Principal struct{ ID, Name string }

type ctxKey struct{}

// WithPrincipal returns ctx carrying p. It sets neither the admin mark nor a device principal.
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, ctxKey{}, p)
}

// PrincipalFrom is the caller of a request's context; absent for every other credential.
func PrincipalFrom(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(ctxKey{}).(Principal)
	return p, ok
}

// Authenticator turns a bearer into a caller. The middleware holds one; the nex module implements it.
type Authenticator interface {
	// AuthenticateCaller: ok only for the token of a caller that is not revoked.
	AuthenticateCaller(token string) (Principal, bool)
}
