package accounts

var agentProvider = map[string]string{"cc": "claude", "codex": "codex"}

// NoteTranscript implements accounts.ConversationNoter. It is called from the hook path: no I/O, no waiting.
func (m *Module) NoteTranscript(agentType, sessionID, path string) {
	provider, ok := agentProvider[agentType]
	if !ok || sessionID == "" || path == "" || m.conv == nil {
		return
	}
	if id, ok := m.store.AccountOfTranscript(provider, path); ok {
		m.conv.note(convRow{sessionID, provider, id})
	}
}
