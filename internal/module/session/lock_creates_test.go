package session

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLockCreates_HoldsCreateMu(t *testing.T) {
	mod := &SessionModule{}
	unlock, err := mod.LockCreates(context.Background())
	require.NoError(t, err)
	assert.False(t, mod.createMu.TryLock(), "a create must wait while the lock is held")
	unlock()
	requireCreateMuFree(t, mod)
}

func TestLockCreates_GivesUpWithContext(t *testing.T) {
	mod := &SessionModule{}
	unlock, err := mod.LockCreates(context.Background())
	require.NoError(t, err)
	defer unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = mod.LockCreates(ctx)
	assert.ErrorIs(t, err, context.DeadlineExceeded)
}
