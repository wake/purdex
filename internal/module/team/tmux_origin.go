package teammod

// What tmux says about the pane a registry entry runs in: the generation of the server, the code of the session and its name now. The
// roster and the fresh list carry them (tmux_instance, code, tmux_session) so an App can tell a seat from a same-named session of a
// restarted tmux, and find it after a rename (the registry keeps the name the agent started under, #4704).

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/wake/purdex/internal/module/session"
	ipeers "github.com/wake/purdex/internal/peers"
	"github.com/wake/purdex/internal/team"
	"github.com/wake/purdex/internal/tmux"
)

// originProbeTimeout bounds ALL the pane reads of one roster build or fresh list: they must not wait on a tmux that does not answer,
// whatever the number of sessions (a read that finds the budget spent answers at once).
const originProbeTimeout = 2 * time.Second

var originPanePattern = regexp.MustCompile(`^%[0-9]+$`)

// originPane is the pane id of an Origin.Tmux ("<session>:@<win>.%<pane>"); "" when the session is not in tmux.
func originPane(origin string) string {
	i := strings.LastIndex(origin, ".%")
	if i < 0 {
		return ""
	}
	if pane := origin[i+1:]; originPanePattern.MatchString(pane) {
		return pane
	}
	return ""
}

// startedUnderServer says whether the agent of o started under the tmux server of the generation instance ("<pid>:<start_time>"): a
// process cannot be in a pane of a server that did not exist yet, so an entry that started BEFORE the server did belongs to an older
// one, and a pane id the restarted server hands out again is not its pane. The registry records the agent's start time when it
// registers (Origin.ProcStart), which survives a tmux session rename, unlike the session name in Origin.Tmux. Either time unreadable
// is "cannot tell" (false): the entry then carries nothing rather than something wrong.
func startedUnderServer(o team.Origin, instance string) bool {
	_, startText, ok := strings.Cut(instance, ":")
	if !ok {
		return false
	}
	serverStart, err := strconv.ParseInt(startText, 10, 64)
	if err != nil || serverStart <= 0 {
		return false
	}
	agentStart, err := ipeers.ParseProcStart(o.ProcStart)
	if err != nil {
		return false
	}
	// Both are creation times cut to the whole second, so an agent that started under the server is never earlier than it; no slack,
	// or an agent that died a second before a quick restart would pass for the new server's.
	return agentStart.Unix() >= serverStart
}

// paneIdentityOf reads the pane an Origin names and checks that the entry belongs to the server that answered (startedUnderServer);
// false when it is not in tmux, tmux is not wired or does not answer, or the entry is older than the server.
func (m *Module) paneIdentityOf(ctx context.Context, o team.Origin) (tmux.PaneIdentity, bool) {
	pane := originPane(o.Tmux)
	if pane == "" || m.tmux == nil {
		return tmux.PaneIdentity{}, false
	}
	id, err := m.tmux.PaneIdentity(ctx, pane, spawnTagOption)
	if err != nil || !startedUnderServer(o, id.Instance) {
		return tmux.PaneIdentity{}, false
	}
	return id, true
}

// sessionCodeOf is the session code of the tmux session an Origin runs in ("" when unknown).
func (m *Module) sessionCodeOf(ctx context.Context, o team.Origin) string {
	id, ok := m.paneIdentityOf(ctx, o)
	if !ok {
		return ""
	}
	code, err := session.EncodeSessionID(id.SessionID)
	if err != nil {
		return ""
	}
	return code
}

// generationMemo reads the tmux generation once for a roster build or a relay sweep: the server has one, so the first pane that
// answers settles it (a pane that does not answer is tried again with the next session, at most maxGenerationMisses times). Each
// entry is then checked against it on its own (startedUnderServer). The pane listing is read once too (nameOf).
type generationMemo struct {
	m      *Module
	ctx    context.Context // one budget for all of it (originProbeTimeout)
	val    string
	misses int

	listed  bool // the pane listing was asked for
	listErr error
	places  map[string]tmux.PanePlacement // by pane id
}

const maxGenerationMisses = 3

func (g *generationMemo) of(o team.Origin) string {
	pane := originPane(o.Tmux)
	if pane == "" {
		return "" // not in tmux: no generation, whatever another session said
	}
	if g.val == "" && g.misses < maxGenerationMisses && g.m.tmux != nil {
		if id, err := g.m.tmux.PaneIdentity(g.ctx, pane, spawnTagOption); err == nil {
			g.val = id.Instance
		} else {
			g.misses++
		}
	}
	if g.val == "" || !startedUnderServer(o, g.val) {
		return ""
	}
	return g.val
}

// nameOf is the name the tmux session of o has now; "" when it is in none (not in tmux, its pane is not listed, an entry older than
// the server). sure is false when tmux cannot say: no answer, or a pane linked into sessions the listing cannot tell apart. The listing
// is read before the generation: if tmux restarts between the two, an entry it listed started before the new server and is refused, so
// a reused pane id does not name it (startedUnderServer compares whole seconds: a restart in the very second it started passes).
func (g *generationMemo) nameOf(o team.Origin) (name string, sure bool) {
	pane := originPane(o.Tmux)
	if pane == "" || g.m.tmux == nil {
		return "", true
	}
	if !g.listed {
		g.listed = true
		ctx, cancel := context.WithTimeout(g.ctx, originProbeTimeout/2) // a listing that hangs leaves time for the generation
		defer cancel()
		g.places, g.listErr = g.m.tmux.ListPanePlacements(ctx)
	}
	p, ok := g.places[pane]
	switch {
	case g.listErr != nil || p.Ambiguous:
		return "", false
	case !ok || p.SessionName == "":
		return "", true
	case g.of(o) == "":
		return "", g.val != ""
	}
	return p.SessionName, true
}

// seat puts on a live seat what tmux says of it now; the registry's name stands when tmux cannot name it.
func (g *generationMemo) seat(s *team.RosterSession, o team.Origin) {
	if !s.Live {
		return
	}
	if name, _ := g.nameOf(o); name != "" {
		s.TmuxSession = name
	}
	s.TmuxInstance = g.of(o)
}

// liveTmuxNames is the name tmux gives now to the session of each active member of this host among rows, by CC session id. One it
// cannot name is absent: the stored name stands. One registry read and one pane listing for all of them.
func (m *Module) liveTmuxNames(ctx context.Context, rows []memberRow) map[string]string {
	var ids []string
	for _, mr := range rows {
		if mr.State == team.MemberActive && !m.isRemoteRow(mr) {
			ids = append(ids, mr.SessionID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	origins, err := m.origins.ResolveOriginsBySession(ids)
	if err != nil {
		m.logf("[team] tmux names of the members: %v", err)
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, originProbeTimeout)
	defer cancel()
	gen := &generationMemo{m: m, ctx: ctx}
	names := map[string]string{}
	for id, o := range origins {
		names[id], _ = gen.nameOf(o)
	}
	return names
}
