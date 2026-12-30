package testcmd

import (
	"context"
	"time"

	"github.com/wake/purdex/internal/wwd/client"
	"github.com/wake/purdex/internal/wwd/wire"
)

// Patient is the wwd client `pdx test` uses: Info and Submit wait longer than the other calls, because a busy wwd is slow to
// answer them and giving up leaves the caller not knowing whether the job was taken (#4385). The rest is the embedded client's.
type Patient struct {
	*client.Client
	slow *client.Client
}

// NewPatient wraps c; timeout bounds Info and Submit.
func NewPatient(c *client.Client, timeout time.Duration) Patient {
	slow := client.New(c.Socket())
	slow.Timeout = timeout
	return Patient{Client: c, slow: slow}
}

func (p Patient) Info(ctx context.Context) (wire.Info, error) { return p.slow.Info(ctx) }

func (p Patient) Submit(ctx context.Context, body any) (wire.JobSubmissionResponse, error) {
	return p.slow.Submit(ctx, body)
}
