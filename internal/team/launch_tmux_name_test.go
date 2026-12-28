package team

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLaunchTmuxName(t *testing.T) {
	const id = "123e4567-e89b-42d3-a456-426614174000"
	got, err := LaunchTmuxName(id)
	require.NoError(t, err)
	assert.Equal(t, "ag-123e4567e8", got)

	spawn, err := SpawnTmuxName(id)
	require.NoError(t, err)
	assert.Equal(t, "tm-123e4567e8", spawn, "the spawn name keeps its prefix")

	up, err := LaunchTmuxName("123E4567-E89B-42D3-A456-426614174000")
	require.NoError(t, err)
	assert.Equal(t, got, up)

	for _, bad := range []string{"", "x", "123e4567-e89b-12d3-a456-426614174000", "{123e4567-e89b-42d3-a456-426614174000}", "123e4567e89b42d3a456426614174000"} {
		_, err := LaunchTmuxName(bad)
		assert.Error(t, err, bad)
	}
}
