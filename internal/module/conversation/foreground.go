package conversation

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/wake/purdex/internal/execstat"
)

const foregroundTimeout = time.Second

// inForeground says whether pid's process group is the foreground one of its terminal: only that group is handed the
// terminal's input. A Claude Code that was Ctrl-Z'd is not, and blind typing would reach the shell (#4635).
func inForeground(ctx context.Context, pid int) (bool, error) {
	if pid <= 0 {
		return false, fmt.Errorf("foreground: no pid (%d)", pid)
	}
	ctx, cancel := context.WithTimeout(ctx, foregroundTimeout)
	defer cancel()
	out, err := execstat.CommandContext(ctx, "conversation.ps-foreground", "ps", "-o", "pgid=", "-o", "tpgid=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return false, fmt.Errorf("foreground: ps: %w", err)
	}
	return parseForeground(string(out))
}

// parseForeground reads `ps -o pgid= -o tpgid=` of one process. tpgid is -1 or 0 without a terminal: not in front.
func parseForeground(out string) (bool, error) {
	f := strings.Fields(out)
	if len(f) != 2 {
		return false, fmt.Errorf("foreground: %d fields from ps", len(f))
	}
	pgid, err := strconv.Atoi(f[0])
	if err != nil || pgid <= 0 {
		return false, fmt.Errorf("foreground: bad pgid")
	}
	tpgid, err := strconv.Atoi(f[1])
	if err != nil {
		return false, fmt.Errorf("foreground: bad tpgid")
	}
	return pgid == tpgid, nil
}
