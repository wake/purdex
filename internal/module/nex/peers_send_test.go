package nex

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	nexen "lab.protype.tw/wake/nexen"
	nexconfig "lab.protype.tw/wake/nexen/config"
	"lab.protype.tw/wake/nexen/execution"
	"lab.protype.tw/wake/nexen/hostcred"
	"lab.protype.tw/wake/nexen/store"

	pdxconfig "github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/peers/execpeers"
)

const pxMsgID = "dddddddd-0000-4000-8000-000000000004"

// fakePeerTurns is the turn a message opened, counting the reads.
type fakePeerTurns struct {
	turn  store.Turn
	found bool
	err   error
	reads int
}

func (f *fakePeerTurns) PeerTurnByMsgID(ctx context.Context, execID, msgID string) (store.Turn, bool, error) {
	f.reads++
	if ctx.Err() != nil {
		return store.Turn{}, false, ctx.Err()
	}
	if execID != "E1" || msgID != pxMsgID {
		return store.Turn{}, false, nil
	}
	return f.turn, f.found, f.err
}

func pxSend(ctx context.Context, svc *fakeNexService, turns *fakePeerTurns) (execpeers.PeerSendResult, error) {
	m := pxModule(&fakeNexStore{})
	m.sys.service, m.sys.peers = svc, turns
	m.opts = nexen.Options{Config: &nexconfig.Config{HostID: "h1"}}
	return (&execPeers{m: m}).Send(ctx, "E1", execpeers.PeerSend{
		FromName: "mlab/a", ReplyTo: "mlab/b", FromMode: "bypass", MsgID: pxMsgID, Text: "hi",
	})
}

func TestExecPeersSend_MapsEveryField(t *testing.T) {
	svc := &fakeNexService{peerRes: execution.PeerResult{TurnID: "T1", Delivery: "delivered"}}
	res, err := pxSend(context.Background(), svc, &fakePeerTurns{})
	require.NoError(t, err)
	assert.Equal(t, execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivered"}, res)
	assert.Equal(t, []execution.PeerRequest{{
		ExecutionID: "E1", PrincipalID: "pdx:h1/peers",
		FromName: "mlab/a", ReplyTo: "mlab/b", FromMode: "bypass", MsgID: pxMsgID, Text: "hi",
	}}, svc.peerReqs)
}

// Every answer of the engine, and that the peer path never does anything but
// send: the service is called once, for the message.
func TestExecPeersSend_Outcomes(t *testing.T) {
	const detail = nativeFailurePrefix + "held: the CLI held the message for a person to release"
	wrap := func(err error) error { return fmt.Errorf("execution E1: /local/path: %w", err) }
	fail := func(kind execpeers.SendErrorKind, detail, reason, turn string) *execpeers.SendError {
		return &execpeers.SendError{Kind: kind, Detail: detail, Reason: reason, TurnID: turn}
	}
	t1 := execution.PeerResult{TurnID: "T1"}
	stalled := fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "stalled"}}
	delivered := execution.PeerResult{TurnID: "T1", Delivery: "delivered"}
	cases := map[string]struct {
		res       execution.PeerResult
		err       error
		turns     fakePeerTurns
		want      execpeers.PeerSendResult
		wantErr   *execpeers.SendError
		wantReads int
	}{
		"delivered": {res: delivered, turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "running", Pid: 7}},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivered"}, wantReads: 1},
		"delivered, then the turn failed for another reason": {res: delivered,
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Pid: 7, Detail: "the process died"}},
			want:  execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivered"}, wantReads: 1},
		"delivered, but the native delivery failed": {res: delivered,
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Pid: 7, Detail: detail}},
			want:  execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain", Reason: "held"}, wantReads: 1},
		"delivered, and the turn cannot be read": {res: delivered, turns: fakePeerTurns{err: errors.New("disk")},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivered"}, wantReads: 1},
		// Another sender's call can claim this turn: Nexen says delivered from
		// then on, before there is a process.
		"delivered, but only claimed": {res: delivered, turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "running"}},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain"}, wantReads: 1},
		"delivered, but the claimed turn never launched": {res: delivered,
			turns:   fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Detail: nativeFailurePrefix + "no_inbox: text"}},
			wantErr: fail("turn_failed", "turn_failed_to_launch", "no_inbox", "T1"), wantReads: 1},
		"queued": {res: execution.PeerResult{TurnID: "T1", Delivery: "queued"},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "queued"}},
		"an answer this daemon does not know": {res: execution.PeerResult{TurnID: "T1", Delivery: "steered"},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain"}},

		"disabled":     {err: execution.ErrPeerDisabled, wantErr: fail("disabled", "peer_messages_disabled", "", "")},
		"queue full":   {err: wrap(execution.ErrPeerQueueFull), wantErr: fail("queue_full", "peer_queue_full", "", "")},
		"invalid":      {err: wrap(execution.ErrPeerInvalid), wantErr: fail("invalid", "peer_message_invalid", "", "")},
		"invalid text": {err: wrap(store.ErrInvalidMessageText), wantErr: fail("invalid", "message_text_invalid", "", "")},
		"terminal": {res: t1, err: wrap(store.ErrExecutionTerminal), turns: stalled,
			wantErr: fail("gone", "execution_terminal", "", "T1"), wantReads: 1},
		"terminal, before a turn": {err: wrap(store.ErrExecutionTerminal), wantErr: fail("gone", "execution_terminal", "", "")},
		"archived":                {err: wrap(store.ErrExecutionArchived), wantErr: fail("gone", "execution_archived", "", "")},
		"not found":               {err: wrap(store.ErrNotFound), wantErr: fail("gone", "execution_not_found", "", "")},
		"no login":                {err: wrap(hostcred.ErrNoCredential), wantErr: fail("credential", "credential_unavailable", "", "")},
		"expired":                 {err: wrap(hostcred.ErrExpired), wantErr: fail("credential", "credential_unavailable", "", "")},
		"unreadable":              {err: wrap(hostcred.ErrUnreadable), wantErr: fail("credential", "credential_unavailable", "", "")},
		"stalled": {res: t1, err: wrap(execution.ErrTurnStalled), turns: stalled,
			wantErr: fail("turn_failed", "turn_stalled", "", "T1"), wantReads: 1},
		// Unarchived in between, and another call ran the turn.
		"archived, but the turn ran": {res: t1, err: wrap(store.ErrExecutionArchived),
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "running", Pid: 7}},
			want:  execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain"}, wantReads: 1},
		"never launched, and the turn cannot be read": {res: t1, err: wrap(execution.ErrTurnFailedToLaunch), turns: fakePeerTurns{err: errors.New("disk")},
			want: execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain"}, wantReads: 1},
		// In prompt mode the message is on stdin before the handshake.
		"never launched, after the handshake began": {res: t1, err: wrap(execution.ErrTurnFailedToLaunch),
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Detail: handshakeFailurePrefix + ": EOF"}},
			want:  execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain", Reason: "handshake_failed"}, wantReads: 1},
		"never launched, while the prompt was being written": {res: t1, err: wrap(execution.ErrTurnFailedToLaunch),
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Detail: inputFailurePrefix + ": did not finish"}},
			want:  execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain", Reason: "input_write_failed"}, wantReads: 1},
		"never launched": {res: t1, err: wrap(execution.ErrTurnFailedToLaunch),
			turns:   fakePeerTurns{found: true, turn: store.Turn{ID: "T1", State: "done", Detail: nativeFailurePrefix + "no_inbox: text"}},
			wantErr: fail("turn_failed", "turn_failed_to_launch", "no_inbox", "T1"), wantReads: 1},

		// An error nobody listed says nothing by itself: whether the message
		// has a turn is what decides if the sender may send it again.
		"unlisted, no turn": {err: wrap(errors.New("boom")), wantErr: fail("internal", "internal", "", ""), wantReads: 1},
		"unlisted, a turn the engine did not name": {err: wrap(errors.New("boom")),
			turns: fakePeerTurns{found: true, turn: store.Turn{ID: "T9"}},
			want:  execpeers.PeerSendResult{TurnID: "T9", Delivery: "delivery_uncertain"}, wantReads: 1},
		"unlisted, and the turn cannot be read": {err: wrap(errors.New("boom")), turns: fakePeerTurns{err: errors.New("disk")},
			want: execpeers.PeerSendResult{Delivery: "delivery_uncertain"}, wantReads: 1},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			svc := &fakeNexService{peerRes: tc.res, peerErr: tc.err}
			turns := tc.turns
			res, err := pxSend(context.Background(), svc, &turns)
			if tc.wantErr == nil {
				require.NoError(t, err)
			} else {
				var se *execpeers.SendError
				require.ErrorAs(t, err, &se)
				assert.Equal(t, tc.wantErr, se)
				assert.NotContains(t, err.Error(), "/local/path")
			}
			assert.Equal(t, tc.want, res)
			assert.Equal(t, tc.wantReads, turns.reads, "reads of the turn")
			assert.Equal(t, []string{"peer_message"}, svc.Calls())
		})
	}
}

// The caller's ctx ending is exactly when the outcome is unknown, so the turn
// is still looked up.
func TestExecPeersSend_LooksUpTheTurnAfterTheCallerLeft(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	res, err := pxSend(ctx, &fakeNexService{peerErr: context.Canceled}, &fakePeerTurns{found: true, turn: store.Turn{ID: "T1"}})
	require.NoError(t, err)
	assert.Equal(t, execpeers.PeerSendResult{TurnID: "T1", Delivery: "delivery_uncertain"}, res)
}

// Without an id the message's turn could never be found again.
func TestExecPeersSend_NeedsAMsgID(t *testing.T) {
	svc := &fakeNexService{}
	m := pxModule(&fakeNexStore{})
	m.sys.service, m.sys.peers = svc, &fakePeerTurns{}
	m.opts = nexen.Options{Config: &nexconfig.Config{HostID: "h1"}}
	_, err := (&execPeers{m: m}).Send(context.Background(), "E1", execpeers.PeerSend{FromName: "a", Text: "hi"})
	var se *execpeers.SendError
	require.ErrorAs(t, err, &se)
	assert.Equal(t, execpeers.SendInvalid, se.Kind)
	assert.Empty(t, svc.Calls())
}

// The real engine with a fake claude. A shell script cannot bind an inbox
// socket, so the script re-executes this test binary, which runs
// runFakePeerCLI before any test (see init).

func init() {
	if mode := os.Getenv("PDX_FAKE_PEER_CLI"); mode != "" {
		runFakePeerCLI(mode, os.Getenv("PDX_FAKE_PEER_SOCKDIR"))
		os.Exit(0)
	}
}

// runFakePeerCLI modes: ok (the message starts a turn), held (it is held for a
// person), exit (ends before there is an inbox), read (reads the message from
// stdin, then ends).
func runFakePeerCLI(mode, sockDir string) {
	time.AfterFunc(60*time.Second, func() { os.Exit(1) }) // never outlive a dead test
	if mode == "read" {
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	}
	if mode == "exit" || mode == "read" {
		os.Exit(3)
	}
	check := func(err error) {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}
	emit := func(v map[string]any) { check(json.NewEncoder(os.Stdout).Encode(v)) }

	sock := filepath.Join(sockDir, fmt.Sprintf("%d.sock", os.Getpid()))
	ln, err := net.Listen("unix", sock)
	check(err)
	dir := os.Getenv("CLAUDE_CONFIG_DIR")
	if dir == "" {
		dir = filepath.Join(os.Getenv("HOME"), ".claude")
	}
	dir = filepath.Join(dir, "sessions")
	check(os.MkdirAll(dir, 0o700))
	reg, err := json.Marshal(map[string]any{"pid": os.Getpid(), "messagingSocketPath": sock})
	check(err)
	check(os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d.json", os.Getpid())), reg, 0o600))

	conn, err := ln.Accept()
	check(err)
	var frame struct {
		MsgID string `json:"msg_id"`
	}
	check(json.NewDecoder(conn).Decode(&frame))
	if mode == "held" {
		emit(map[string]any{"type": "system", "subtype": "peer_message_hold", "state": "held", "cause": "mode-mismatch"})
		select {}
	}
	emit(map[string]any{"type": "system", "subtype": "init", "session_id": "sess-fake", "capabilities": []string{}})
	emit(map[string]any{"type": "result", "session_id": "sess-fake", "subtype": "success",
		"origin": map[string]any{"kind": "peer", "msg_id": frame.MsgID}})
	_, _ = os.Stdin.Read(make([]byte, 1)) // ends when Nexen closes stdin
}

func TestExecPeersSend_RealEngine(t *testing.T) {
	cases := map[string]struct {
		delivery, mode string
		want           execpeers.PeerSendResult
		wantErr        *execpeers.SendError
	}{
		"prompt":                     {delivery: "prompt", want: execpeers.PeerSendResult{Delivery: "delivered"}},
		"prompt, read, not begun":    {delivery: "prompt", mode: "read", want: execpeers.PeerSendResult{Delivery: "delivery_uncertain", Reason: "handshake_failed"}},
		"native":                     {delivery: "native", mode: "ok", want: execpeers.PeerSendResult{Delivery: "delivered"}},
		"native, written, not begun": {delivery: "native", mode: "held", want: execpeers.PeerSendResult{Delivery: "delivery_uncertain", Reason: "held"}},
		"native, nothing written": {delivery: "native", mode: "exit",
			wantErr: &execpeers.SendError{Kind: execpeers.SendTurnFailed, Detail: "turn_failed_to_launch", Reason: "exited"}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			sockDir, err := os.MkdirTemp("/tmp", "pdxpeer") // a unix socket path has to be short
			require.NoError(t, err)
			t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
			self, err := os.Executable()
			require.NoError(t, err)
			modeFile := filepath.Join(sockDir, "mode")
			f := newMountFixtureWith(t, func(cfg *pdxconfig.Config) {
				cfg.Nex.Peer.Enabled, cfg.Nex.Peer.Delivery = true, tc.delivery
				// The first turn is an ordinary one; the mode file turns the later ones into the fake peer CLI.
				cfg.Nex.ClaudeBin = writeScript(t, t.TempDir(), "claude", fmt.Sprintf(`#!/bin/sh
if [ -s '%s' ]; then
  PDX_FAKE_PEER_CLI=$(cat '%s') PDX_FAKE_PEER_SOCKDIR='%s' exec '%s' "$@"
fi
`, modeFile, modeFile, sockDir, self)+fakeTurnClaude)
			})
			id := f.delegate(t)
			f.waitTurnDone(t, id, 1)
			require.NoError(t, os.WriteFile(modeFile, []byte(tc.mode), 0o600))
			// A later turn resumes, and the fake never wrote the transcript that takes.
			exec, err := f.m.getExecution(context.Background(), id)
			require.NoError(t, err)
			require.NotEmpty(t, exec.TranscriptPath)
			require.NoError(t, os.MkdirAll(filepath.Dir(exec.TranscriptPath), 0o755))
			require.NoError(t, os.WriteFile(exec.TranscriptPath, []byte("{}\n"), 0o600))

			res, err := (&execPeers{m: f.m}).Send(context.Background(), id,
				execpeers.PeerSend{FromName: "mlab/a", ReplyTo: "mlab/a", MsgID: pxMsgID, Text: "hi"})
			if tc.wantErr != nil {
				var se *execpeers.SendError
				require.ErrorAs(t, err, &se)
				assert.NotEmpty(t, se.TurnID)
				se.TurnID = ""
				assert.Equal(t, tc.wantErr, se)
				return
			}
			require.NoError(t, err)
			assert.NotEmpty(t, res.TurnID)
			res.TurnID = ""
			assert.Equal(t, tc.want, res)
		})
	}
}
