package conversation

import (
	"encoding/json"
	"fmt"
	"strconv"

	"github.com/wake/purdex/internal/convmodel"
)

// indexedItem is a §8.1 item with its API-only `index`: its 0-based position in its turn's FULL item list (items the
// size cap dropped still count). The model and the golden fixtures do not carry it; it exists on API answers so a client
// can place an item without guessing, and tell an update of an omitted item from a new one (spec §8.2 client rules).
type indexedItem struct {
	convmodel.Item
	index int
	// clientMsgID names, on a user item, the client_msg_id of the request the daemon sent to the mod that wrote it (U3-2);
	// the model does not carry it, the transcript does not have it.
	clientMsgID string
}

func (i indexedItem) MarshalJSON() ([]byte, error) {
	item := i.Item
	if i.clientMsgID != "" && item.User != nil {
		u := *item.User // never the cached item itself
		u.ClientMsgID = i.clientMsgID
		item.User = &u
	}
	b, err := item.MarshalJSON()
	if err != nil {
		return nil, err
	}
	if i.User == nil && i.AgentText == nil && i.Thinking == nil && i.Step == nil && i.System == nil {
		// an item of a type this daemon does not know is written back as the received object, which may carry an
		// `index` of its own: the server's value replaces it (exactly one member), and a non-object is an error
		var m map[string]json.RawMessage
		if err := json.Unmarshal(b, &m); err != nil || m == nil {
			return nil, fmt.Errorf("conversation: an item of unknown type is not a JSON object: %q", b)
		}
		m["index"] = json.RawMessage(strconv.Itoa(i.index))
		return json.Marshal(m)
	}
	if len(b) < 2 || b[0] != '{' || b[len(b)-1] != '}' {
		return nil, fmt.Errorf("conversation: an item is not a JSON object: %q", b)
	}
	field := `"index":` + strconv.Itoa(i.index)
	if len(b) == 2 {
		return []byte("{" + field + "}"), nil
	}
	out := make([]byte, 0, len(b)+len(field)+2)
	out = append(out, b[:len(b)-1]...)
	out = append(out, ',')
	out = append(out, field...)
	return append(out, '}'), nil
}

// indexItems numbers items that start at position first of their turn's full list.
func indexItems(items []convmodel.Item, first int, echo map[string]string) []indexedItem {
	out := make([]indexedItem, len(items))
	for i, it := range items {
		out[i] = indexedItem{Item: it, index: first + i, clientMsgID: echoOf(it, echo)}
	}
	return out
}

// echoOf is the client_msg_id named for a user item ("" for any other item or no pairing).
func echoOf(it convmodel.Item, echo map[string]string) string {
	if it.User == nil || echo == nil {
		return ""
	}
	return echo[it.User.ID]
}

// indexedItemsAt pairs items with the positions the entry computed for them.
func indexedItemsAt(items []convmodel.Item, at []int, echo map[string]string) []indexedItem {
	out := make([]indexedItem, len(items))
	for i, it := range items {
		out[i] = indexedItem{Item: it, index: at[i], clientMsgID: echoOf(it, echo)}
	}
	return out
}

// apiTurn is convmodel.Turn on the wire with indexed items (same fields and tags; the model's own MarshalJSON would
// hide the shadowing, so the struct is spelled out).
type apiTurn struct {
	ID           string               `json:"id"`
	Index        int                  `json:"index"`
	StartedAt    int64                `json:"started_at"`
	EndedAt      *int64               `json:"ended_at,omitempty"`
	Outcome      convmodel.Outcome    `json:"outcome"`
	Error        *convmodel.TurnError `json:"error,omitempty"`
	DurationMS   *int64               `json:"duration_ms,omitempty"`
	OutputTokens int64                `json:"output_tokens,omitempty"`
	Items        []indexedItem        `json:"items"`
	OmittedItems int                  `json:"omitted_items,omitempty"`
}

// apiTurns converts a window's turns: the first shown item of a turn that carries omitted_items N is at index N.
func apiTurns(turns []convmodel.Turn, echo map[string]string) []apiTurn {
	out := make([]apiTurn, len(turns))
	for i, t := range turns {
		out[i] = apiTurn{ID: t.ID, Index: t.Index, StartedAt: t.StartedAt, EndedAt: t.EndedAt, Outcome: t.Outcome,
			Error: t.Error, DurationMS: t.DurationMS, OutputTokens: t.OutputTokens, Items: indexItems(t.Items, t.OmittedItems, echo), OmittedItems: t.OmittedItems}
	}
	return out
}

// encodeAPITurn is how a turn is encoded on the wire, for the window's size budget (the index and echo id per item included).
func encodeAPITurn(t convmodel.Turn, echo map[string]string) ([]byte, error) {
	return json.Marshal(apiTurns([]convmodel.Turn{t}, echo)[0])
}

// conversationJSON is convmodel.Conversation on the wire with indexed items.
type conversationJSON struct {
	Key          convmodel.Key           `json:"key"`
	Backend      string                  `json:"backend,omitempty"`
	Provider     string                  `json:"provider"`
	Title        string                  `json:"title"`
	Status       string                  `json:"status,omitempty"`
	Capabilities *convmodel.Capabilities `json:"capabilities,omitempty"`
	Usage        *convmodel.Usage        `json:"usage,omitempty"`
	Settings     *convmodel.Settings     `json:"settings,omitempty"`
	Turns        []apiTurn               `json:"turns"`
}

var _ json.Marshaler = indexedItem{}
