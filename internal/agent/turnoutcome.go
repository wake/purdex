package agent

// The values of NormalizedEvent.Outcome: how the last turn ended, when the
// daemon has evidence. No value means "not known", never "succeeded".
const (
	OutcomeInterrupted = "interrupted" // only with status idle
	OutcomeFailed      = "failed"      // only with status error
)

// TurnFailure is why a turn failed, from the StopFailure hook.
type TurnFailure struct {
	Kind    string `json:"kind"`    // StopFailure.error as sent
	Message string `json:"message"` // error_details, at most 200 runes
}
