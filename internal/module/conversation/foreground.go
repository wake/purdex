package conversation

import "context"

func inForeground(ctx context.Context, pid int) (bool, error) { return false, nil }

func parseForeground(out string) (bool, error) { return false, nil }
