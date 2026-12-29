package ccnorm

import "encoding/hex"

// Segment starts the next file of a transcript that Claude Code split over several (#4329). Offsets go on from Next, and
// so does everything carried across rows: the first rows of a file often belong to the last turn of the one before. A
// new file can open with rows copied from the earlier one, so from here a message row whose uuid an earlier segment had
// is left out (Stats.Skipped "replayed_uuid"). more says another segment follows, so this one's uuids are kept.
func (n *Normalizer) Segment(more bool) {
	n.seg++
	n.keepSeen = more
	if n.seen == nil {
		n.seen = map[[16]byte]int{}
	}
}

func (n *Normalizer) replayed(l *rawLine) bool {
	if n.seen == nil || l.sidechain { // a sidechain row is not in the model: it must not stand for one that is
		return false
	}
	switch l.typ {
	case "user", "assistant", "system", "attachment":
	default: // titles, queue operations: repeating them is harmless, and a queue row's uuid names something else
		return false
	}
	id, ok := uuidKey(l.uuid)
	if !ok {
		return false
	}
	if first, dup := n.seen[id]; dup {
		return first < n.seg // twice in one segment is not a copy
	}
	if n.keepSeen {
		n.seen[id] = n.seg
	}
	return false
}

func uuidKey(s string) (k [16]byte, ok bool) {
	if len(s) != 36 || s[8] != '-' || s[13] != '-' || s[18] != '-' || s[23] != '-' {
		return k, false
	}
	_, err := hex.Decode(k[:], []byte(s[:8]+s[9:13]+s[14:18]+s[19:23]+s[24:]))
	return k, err == nil
}
