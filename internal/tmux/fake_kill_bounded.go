package tmux

// KillSessionIfInstanceBounded is the plain kill: the fake answers at once.
func (f *FakeExecutor) KillSessionIfInstanceBounded(sessionID, expectedInstance string) (bool, error) {
	return f.KillSessionIfInstance(sessionID, expectedInstance)
}
