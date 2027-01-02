package tmux

// KillSessionIfInstanceBounded is the plain kill: the fake answers at once.
func (f *FakeExecutor) KillSessionIfInstanceBounded(sessionID, expectedInstance string) (bool, error) {
	return f.KillSessionIfInstance(sessionID, expectedInstance)
}

// KillSessionIfTaggedBounded is the plain kill: the fake answers at once.
func (f *FakeExecutor) KillSessionIfTaggedBounded(sessionID, expectedInstance, option, value string) (bool, error) {
	return f.KillSessionIfTagged(sessionID, expectedInstance, option, value)
}
