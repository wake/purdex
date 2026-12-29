package ccnorm

import (
	"bytes"
	"encoding/json"
	"unicode/utf8"
)

// A row is taken apart in one pass, its members as slices of the line: encoding/json checks and copies every nesting
// level again, which was most of the time of a first read (#4337). The split assumes valid JSON, or a row whose content
// is not used; it declines (ok false) whatever it cannot be sure to read as encoding/json does, and the caller asks that.

// readTypes are the row types the normalizer handles. A row of another type is only counted, so it is not checked to be
// valid JSON. A test compares the list with the types the package's code tests for.
var readTypes = map[string]bool{
	"user": true, "assistant": true, "system": true, "attachment": true,
	"custom-title": true, "ai-title": true, "queue-operation": true,
}

// stdJSONOnly makes encoding/json do all the decoding: the reference of the tests, never set elsewhere.
var stdJSONOnly bool

// unreadRow reports that a row is certainly of a type that is only counted. An attachment never is: whatever its kind,
// its entrypoint and uuid count for later rows.
func unreadRow(o object) bool {
	typ := o.str("type")
	return typ != "" && !readTypes[typ] && json.Valid(o["type"])
}

// splitObject is the members of the object that b is, by key, each value a slice of b. It declines a repeated key and a
// key that is escaped or not UTF-8.
func splitObject(b []byte) (object, bool) {
	if len(b) == 0 || b[0] != '{' {
		return nil, false
	}
	o := make(object, 8)
	i := skipSpace(b, 1)
	if i < len(b) && b[i] == '}' {
		return o, skipSpace(b, i+1) == len(b)
	}
	for {
		if i >= len(b) || b[i] != '"' {
			return nil, false
		}
		end := stringEnd(b, i)
		if end < 0 {
			return nil, false
		}
		key := b[i+1 : end-1]
		if bytes.IndexByte(key, '\\') >= 0 || !utf8.Valid(key) {
			return nil, false
		}
		if i = skipSpace(b, end); i >= len(b) || b[i] != ':' {
			return nil, false
		}
		i = skipSpace(b, i+1)
		if end = valueEnd(b, i); end < 0 {
			return nil, false
		}
		if _, dup := o[string(key)]; dup {
			return nil, false
		}
		o[string(key)] = b[i:end:end]
		if i = skipSpace(b, end); i >= len(b) {
			return nil, false
		}
		switch b[i] {
		case '}':
			return o, skipSpace(b, i+1) == len(b)
		case ',':
			i = skipSpace(b, i+1)
		default:
			return nil, false
		}
	}
}

// splitArray is the elements of the array that b is, each a slice of b.
func splitArray(b []byte) ([]json.RawMessage, bool) {
	if len(b) == 0 || b[0] != '[' {
		return nil, false
	}
	var out []json.RawMessage
	i := skipSpace(b, 1)
	if i < len(b) && b[i] == ']' {
		return out, skipSpace(b, i+1) == len(b)
	}
	for {
		end := valueEnd(b, i)
		if end < 0 {
			return nil, false
		}
		out = append(out, b[i:end:end])
		if i = skipSpace(b, end); i >= len(b) {
			return nil, false
		}
		switch b[i] {
		case ']':
			return out, skipSpace(b, i+1) == len(b)
		case ',':
			i = skipSpace(b, i+1)
		default:
			return nil, false
		}
	}
}

// valueEnd is the index after the value that starts at i, -1 when it does not end in b. Of a value only a number or a
// literal is checked.
func valueEnd(b []byte, i int) int {
	if i >= len(b) {
		return -1
	}
	switch b[i] {
	case '"':
		return stringEnd(b, i)
	case '{', '[':
		for depth := 0; i < len(b); i++ {
			switch b[i] {
			case '"':
				end := stringEnd(b, i)
				if end < 0 {
					return -1
				}
				i = end - 1
			case '{', '[':
				depth++
			case '}', ']':
				if depth--; depth == 0 {
					return i + 1
				}
			}
		}
		return -1
	}
	start := i // a number or a literal
	for i < len(b) && b[i] > ' ' && b[i] != ',' && b[i] != '}' && b[i] != ']' {
		i++
	}
	if !json.Valid(b[start:i]) {
		return -1
	}
	return i
}

// stringEnd is the index after the closing quote of the string whose opening quote is at i, -1 when there is none.
func stringEnd(b []byte, i int) int {
	first := i + 1
	for from := first; ; {
		q := bytes.IndexByte(b[from:], '"')
		if q < 0 {
			return -1
		}
		q += from
		esc := q
		for esc > first && b[esc-1] == '\\' {
			esc--
		}
		if (q-esc)%2 == 0 { // an even run of backslashes escapes itself, not the quote
			return q + 1
		}
		from = q + 1
	}
}

func skipSpace(b []byte, i int) int {
	for i < len(b) && (b[i] == ' ' || b[i] == '\t' || b[i] == '\n' || b[i] == '\r') {
		i++
	}
	return i
}
