package push

import (
	"encoding/json"
	"sync"

	"github.com/wake/purdex/internal/team"
)

// maxAskedQuestions bounds the questions remembered as pushed; the oldest is forgotten first.
const maxAskedQuestions = 1024

// askedQuestions is the AskUserQuestion dialogs whose push APNs accepted on some device, by (session id, tool_use_id): one dialog can have
// several rows (the mod re-opens a lapsed one) and is pushed once. In memory only.
type askedQuestions struct {
	mu    sync.Mutex
	set   map[questionKey]bool
	order []questionKey // insertion order, for the bound
}

type questionKey struct{ sid, toolUse string }

// questionOf is a hook_ask's key; false for another kind or a row without both ids.
func questionOf(a team.Approval) (questionKey, bool) {
	var p team.HookAskPayload
	if a.Kind != team.KindHookAsk || json.Unmarshal(a.Payload, &p) != nil || p.ToolUseID == "" || a.Origin.SessionID == "" {
		return questionKey{}, false
	}
	return questionKey{a.Origin.SessionID, p.ToolUseID}, true
}

func (q *askedQuestions) has(a team.Approval) bool {
	k, ok := questionOf(a)
	q.mu.Lock()
	defer q.mu.Unlock()
	return ok && q.set[k]
}

func (q *askedQuestions) add(a team.Approval) {
	k, ok := questionOf(a)
	q.mu.Lock()
	defer q.mu.Unlock()
	if !ok || q.set[k] {
		return
	}
	if q.set == nil {
		q.set = map[questionKey]bool{}
	}
	if len(q.order) >= maxAskedQuestions {
		delete(q.set, q.order[0])
		q.order = q.order[1:]
	}
	q.set[k] = true
	q.order = append(q.order, k)
}
