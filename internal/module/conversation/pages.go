package conversation

import (
	"errors"
	"math"
	"strconv"

	"github.com/wake/purdex/internal/convfeed"
)

// errBadCursor is a page cursor that does not parse or whose position is out of range.
var errBadCursor = errors.New("conversation: bad page cursor")

// encodePage is "<epoch>:<turn × 2^32 + pos>": the last message of a batch, the next batch starts older than it.
func encodePage(epoch string, turn, pos int) string {
	return epoch + ":" + strconv.FormatUint(uint64(turn)<<32|uint64(uint32(pos)), 10)
}

// parsePage is the inverse of encodePage. A foreign epoch is not an error here; the caller compares it.
func parsePage(s string) (epoch string, turn, pos int, err error) {
	epoch, n, err := convfeed.ParseCursor(s)
	if err != nil || n>>32 > math.MaxInt32 {
		return "", 0, 0, errBadCursor
	}
	return epoch, int(n >> 32), int(uint32(n)), nil
}

// older reports whether message (mt, mp) comes before position (t, p): turn first, then position within the turn.
func older(mt, mp, t, p int) bool {
	return mt < t || mt == t && mp < p
}
