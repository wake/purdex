package conversation

import (
	"log"
	"net/http"
	"os"
	"os/exec"

	"lab.protype.tw/wake/nexen/account"

	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/convfeed"
	"github.com/wake/purdex/internal/httpx"
	"github.com/wake/purdex/internal/slashcmds"
)

type slashCommandsJSON struct {
	Commands []slashCommandJSON `json:"commands"`
	Models   []slashModelJSON   `json:"models"`
}

type slashCommandJSON struct {
	Name        string   `json:"name"`
	Aliases     []string `json:"aliases"`
	Hint        string   `json:"hint"`
	Description string   `json:"description"`
}

type slashModelJSON struct {
	Value   string   `json:"value"`
	Name    string   `json:"name"`
	Efforts []string `json:"efforts"`
}

// handleSlashCommands answers GET /api/slash-commands?session=<code> | ?execution=<id>: the commands the input box may
// send into that conversation, and the models. The working directory and profile are the daemon's own lookup, never the
// caller's.
func (m *Module) handleSlashCommands(w http.ResponseWriter, r *http.Request) {
	code, execID := r.URL.Query().Get("session"), r.URL.Query().Get("execution")
	if (code == "") == (execID == "") {
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	unavailable := func() { writeError(w, http.StatusServiceUnavailable, "commands_unavailable") }
	out := slashCommandsJSON{Commands: []slashCommandJSON{}, Models: []slashModelJSON{}}
	opts := slashcmds.Options{Sources: slashcmds.SourcesUser}
	where := slashcmds.Terminal
	if code != "" {
		td := m.typedDeps()
		if td == nil {
			unavailable()
			return
		}
		owner, ok := m.resolveClaudeOwner(w, r, td, code, "")
		if !ok {
			return
		}
		opts.Cwd = owner.Cwd
	} else {
		var src convfeed.SlashContextSource
		if svc, ok := m.core.Registry.Get(convfeed.ExecOwnerKey); ok {
			src, _ = svc.(convfeed.SlashContextSource)
		}
		if src == nil {
			unavailable()
			return
		}
		sc, found, err := src.SlashContext(r.Context(), execID)
		switch {
		case err != nil:
			unavailable()
			return
		case !found:
			writeError(w, http.StatusNotFound, "execution_not_found")
			return
		case sc.Confined:
			httpx.WriteJSON(w, http.StatusOK, out)
			return
		}
		opts.Cwd, where = sc.Cwd, slashcmds.Worker
		if !sc.InheritsSettings {
			opts.Sources = ""
		}
	}
	// never ask in the daemon's own directory
	if opts.Cwd == "" {
		unavailable()
		return
	}
	var err error
	if opts.Bin, err = m.claudeBin(); err != nil {
		unavailable()
		return
	}
	if opts.Env, err = account.BuildAgentEnv(nil); err != nil {
		unavailable()
		return
	}
	answer, err := m.slash.Get(r.Context(), m.lifetime(), opts)
	if err != nil {
		log.Printf("[conversation] %v", err) // carries nothing the CLI printed
		unavailable()
		return
	}
	// the answer is shared with other requests: copied, never changed
	for _, c := range slashcmds.Allowed(answer.Commands, where) {
		out.Commands = append(out.Commands, slashCommandJSON{Name: c.Name, Aliases: append([]string{}, c.Aliases...), Hint: c.Hint, Description: c.Description})
	}
	for _, model := range answer.Models {
		if model.Overflow || model.Value == "default" {
			continue
		}
		out.Models = append(out.Models, slashModelJSON{Value: model.Value, Name: model.Name, Efforts: append([]string{}, model.Efforts...)})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// claudeBin is nex.claude_bin, else claude on the PATH.
func (m *Module) claudeBin() (string, error) {
	m.core.CfgMu.RLock()
	nex := config.NexConfig{ClaudeBin: m.core.Cfg.Nex.ClaudeBin}
	m.core.CfgMu.RUnlock()
	if nex.ClaudeBin == "" {
		return exec.LookPath("claude")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return nex.Expanded(home).ClaudeBin, nil
}
