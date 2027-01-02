package convfeed

import (
	"slices"
	"time"
)

// CacheResult says how a read found its conversation in the cache.
type CacheResult string

const (
	CacheHit     CacheResult = "hit"     // the entry already held content; only what is new was read
	CacheFirst   CacheResult = "first"   // the first read of this conversation since the process started
	CacheEvicted CacheResult = "evicted" // dropped earlier to keep the cache within its size
	CacheIdle    CacheResult = "idle"    // dropped earlier for not being used
	CacheReset   CacheResult = "reset"   // the file was replaced or rewritten: read from the start
	CacheOther   CacheResult = "other"   // not known: the record of drops overflowed
)

// ReadStats is what one Refresh measured; Source.Stats collects it, and a retry of the same request adds to it.
type ReadStats struct {
	Cache               CacheResult
	Lock, Search, Parse time.Duration
	Bytes, NewBytes     int64
	Done                time.Time // when the last Refresh ended
}

// CopySince is how long the model's last deep copy took, if it ended after t; 0 otherwise. It takes no lock.
func (e *Entry) CopySince(t time.Time) time.Duration {
	if c := e.copied.Load(); c != nil && c.at.After(t) {
		return c.took
	}
	return 0
}

type copyMark struct {
	at   time.Time
	took time.Duration
}

// cacheResults is what Entry.born indexes, so the cache can read it without the entry's lock; 0 is CacheFirst.
var cacheResults = []CacheResult{CacheFirst, CacheEvicted, CacheIdle, CacheReset, CacheOther}

func (e *Entry) bornResult() CacheResult { return cacheResults[e.born.Load()] }

func (e *Entry) setBorn(r CacheResult) { e.born.Store(uint32(slices.Index(cacheResults, r))) }

// goneMax bounds the record of why entries were dropped.
const goneMax = 4096
