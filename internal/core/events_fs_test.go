package core

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/wake/purdex/internal/devices"
)

// fs=v1 opts into fs.changed; a device identity never gets it, because the frame carries file paths.
func TestFeaturesOf_Fs(t *testing.T) {
	fsOnly := []string{FeatureFsV1}
	for _, tc := range []struct {
		name, query string
		want        []string
	}{
		{"fs v1", "?fs=v1", fsOnly},
		{"fs v2", "?fs=v2", nil},
		{"fs twice", "?fs=v1&fs=v1", nil},
		{"fs empty", "?fs=", nil},
		{"with the others, fixed order", "?fs=v1&fleet=v1&reads=v1&agent=v2&nex=v1",
			[]string{FeatureNexV1, FeatureAgentV2, FeatureReadsV1, FeatureFleetV1, FeatureFsV1}},
		{"a bad fs leaves reads alone", "?fs=v2&reads=v1", []string{FeatureReadsV1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/ws/host-events"+tc.query, nil)
			assert.Equal(t, tc.want, featuresOf(r))
		})
	}
}

func TestFeaturesOf_FsNotForDevices(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/ws/host-events?fs=v1&reads=v1", nil)
	r = r.WithContext(devices.WithCaller(r.Context(), devices.Caller{Device: &devices.Principal{ID: "d_aaaaaaaaaaaa"}}))
	assert.Equal(t, []string{FeatureReadsV1}, featuresOf(r), "the device keeps what it may have, and not fs")
	admin := httptest.NewRequest(http.MethodGet, "/ws/host-events?fs=v1", nil)
	admin = admin.WithContext(devices.WithCaller(admin.Context(), devices.Caller{Admin: true}))
	assert.Equal(t, []string{FeatureFsV1}, featuresOf(admin))
}

// fs.changed is strict for its own frame only; the connection is not strict for every frame.
func TestSubscriber_FsV1IsNotStrictForEveryFrame(t *testing.T) {
	eb := NewEventsBroadcaster()
	sub := eb.AddTestSubscriberWith(FeatureFsV1)
	defer eb.RemoveTestSubscriber(sub)
	assert.True(t, sub.Wants(FeatureFsV1))
	assert.False(t, sub.strict)
}
