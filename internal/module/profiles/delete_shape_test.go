package profiles

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// putShaped creates a section with the given shape, at rev 1.
func putShaped(t *testing.T, m *Module, pid, section, fingerprint string, ordinal int64) {
	t.Helper()
	req := defaultSectionReq(clientA, 0, hashOf("1"), `{"a":1}`)
	req.Fingerprint, req.Ordinal = fingerprint, ordinal
	rr := serve(m, http.MethodPut, sectionPath(pid, section), mustJSON(t, req))
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
}

func shapedDeletePath(pid, section string, baseRev int64, fingerprint string, ordinal int) string {
	return fmt.Sprintf("%s&fingerprint=%s&ordinal=%d", deleteSectionPath(pid, section, baseRev, clientB), fingerprint, ordinal)
}

func conflictAtRev1() string {
	return `{"reason":"conflict","rev":1,"hash":"` + hashOf("1") + `","payload":{"a":1}}`
}

// The request of 1.0.0-alpha.836, replayed as it sends it (issue #4469): only
// baseRev and clientId. It is the same request its first push sends to clear
// surplus tabs sections. A 404 is what makes 836 read the index again and lock.
func TestDeleteWithoutShapeOfANewerShapeIs404(t *testing.T) {
	m, rec := newTestModule(t)
	pid := createProfile(t, m, "P")
	putShaped(t, m, pid, "tabs.w1", otherFingerprint, 6)
	before := readRaw(t, m.store, pid, "tabs.w1")
	rec.events = nil

	for _, baseRev := range []int64{1, 0} { // the shape is judged before the revision
		rr := serve(m, http.MethodDelete, deleteSectionPath(pid, "tabs.w1", baseRev, clientB), nil)
		require.Equal(t, http.StatusNotFound, rr.Code, rr.Body.String())
	}
	assert.Equal(t, before, readRaw(t, m.store, pid, "tabs.w1"))
	assert.Empty(t, rec.events)
}

func TestDeleteWithoutShapeOrdinalBounds(t *testing.T) {
	for section, bound := range map[string]int64{"hosts": 3, "settings": 15, "workspaces": 1, "tabs.w1": 5} {
		t.Run(section, func(t *testing.T) {
			for ordinal, want := range map[int64]int{bound: http.StatusOK, bound + 1: http.StatusNotFound} {
				m, _ := newTestModule(t)
				pid := createProfile(t, m, "P")
				putShaped(t, m, pid, section, testFingerprint, ordinal)
				rr := serve(m, http.MethodDelete, deleteSectionPath(pid, section, 1, clientB), nil)
				assert.Equal(t, want, rr.Code, "ordinal %d: %s", ordinal, rr.Body.String())
			}
		})
	}
}

func TestDeleteWithShape(t *testing.T) {
	const applied, conflict, schema = "applied", "conflict", "schema"
	for _, tc := range []struct {
		name        string
		fingerprint string
		ordinal     int
		baseRev     int64
		want        string
	}{
		{"same fingerprint, lower ordinal", testFingerprint, 1, 1, applied},
		{"other fingerprint, higher ordinal", otherFingerprint, 8, 1, applied},
		{"other fingerprint, equal ordinal", otherFingerprint, 7, 1, schema},
		{"other fingerprint, lower ordinal", otherFingerprint, 6, 1, schema},
		{"schema before revision", otherFingerprint, 6, 0, schema},
		{"shape passes, stale rev", testFingerprint, 7, 0, conflict},
		{"newer shape, stale rev", otherFingerprint, 8, 0, conflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, rec := newTestModule(t)
			pid := createProfile(t, m, "P")
			putShaped(t, m, pid, "tabs.w1", testFingerprint, 7)
			before := readRaw(t, m.store, pid, "tabs.w1")
			rec.events = nil

			rr := serve(m, http.MethodDelete, shapedDeletePath(pid, "tabs.w1", tc.baseRev, tc.fingerprint, tc.ordinal), nil)
			if tc.want == applied {
				require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
				assert.JSONEq(t, `{"rev":2}`, rr.Body.String())
				assert.Len(t, rec.events, 1)
				// The tombstone keeps the stored shape, not the deleter's.
				fp, ordinal := readShape(t, m.store, pid, "tabs.w1")
				assert.Equal(t, testFingerprint, fp)
				assert.Equal(t, 7, ordinal)
				return
			}
			require.Equal(t, http.StatusConflict, rr.Code, rr.Body.String())
			if tc.want == schema {
				assert.JSONEq(t, `{"reason":"schema","fingerprint":"`+testFingerprint+`","ordinal":7}`, rr.Body.String())
			} else {
				assert.JSONEq(t, conflictAtRev1(), rr.Body.String())
			}
			assert.Equal(t, before, readRaw(t, m.store, pid, "tabs.w1"))
			assert.Empty(t, rec.events)
		})
	}
}

func TestDeleteOfAnAbsentSectionIgnoresShape(t *testing.T) {
	m, _ := newTestModule(t)
	pid := createProfile(t, m, "P")
	putShaped(t, m, pid, "tabs.w1", testFingerprint, 7)
	require.Equal(t, http.StatusOK,
		serve(m, http.MethodDelete, shapedDeletePath(pid, "tabs.w1", 1, testFingerprint, 7), nil).Code)

	for path, rev := range map[string]int{
		deleteSectionPath(pid, "tabs.w1", 1, clientB):               2,
		shapedDeletePath(pid, "tabs.w1", 1, otherFingerprint, 1):    2,
		deleteSectionPath(pid, "tabs.never", 4, clientB):            0,
		shapedDeletePath(pid, "tabs.never", 4, otherFingerprint, 1): 0,
	} {
		rr := serve(m, http.MethodDelete, path, nil)
		require.Equal(t, http.StatusOK, rr.Code, path)
		var body map[string]int
		require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &body))
		assert.Equal(t, rev, body["rev"], path)
	}
}

func TestDeleteBadShapeIs400(t *testing.T) {
	m, _ := newTestModule(t)
	pid := createProfile(t, m, "P")
	putShaped(t, m, pid, "tabs.w1", testFingerprint, 1)
	base := deleteSectionPath(pid, "tabs.w1", 1, clientB)
	fp := "&fingerprint=" + testFingerprint

	for _, query := range []string{
		fp, "&ordinal=1", "&fingerprint=&ordinal=", "&fingerprint=&ordinal=1", "&fingerprint=nope&ordinal=1",
		fp + "&ordinal=", fp + "&ordinal=one", fp + "&ordinal=1.5", fp + "&ordinal=0", fp + "&ordinal=-1",
		fp + "&ordinal=9223372036854775808", "&fingerprint=%ZZ&ordinal=%ZZ",
	} {
		assert.Equal(t, http.StatusBadRequest, serve(m, http.MethodDelete, base+query, nil).Code, query)
	}
	assert.Equal(t, 0, readRaw(t, m.store, pid, "tabs.w1").Deleted)
}
