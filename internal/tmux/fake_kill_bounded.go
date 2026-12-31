package tmux

// The fake answers at once, so its bounded kills are its plain ones.

func (f *FakeExecutor) KillSessionIfInstanceBounded(sessionID, expectedInstance string) (bool, error) {
	return f.KillSessionIfInstance(sessionID, expectedInstance)
}

func (f *FakeExecutor) KillSessionIfTaggedBounded(sessionID, expectedInstance, option, value string) (bool, error) {
	return f.KillSessionIfTagged(sessionID, expectedInstance, option, value)
}
