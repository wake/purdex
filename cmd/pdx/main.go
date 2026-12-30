// cmd/pdx/main.go
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/wake/purdex/cmd/pdx/plugin"
	agentcc "github.com/wake/purdex/internal/agent/cc"
	"github.com/wake/purdex/internal/codexbroker"
	"github.com/wake/purdex/internal/config"
	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/execstat"
	"github.com/wake/purdex/internal/locale"
	accountsmod "github.com/wake/purdex/internal/module/accounts"
	"github.com/wake/purdex/internal/module/agent"
	backupmod "github.com/wake/purdex/internal/module/backup"
	conversationmod "github.com/wake/purdex/internal/module/conversation"
	"github.com/wake/purdex/internal/module/dev"
	devicesmod "github.com/wake/purdex/internal/module/devices"
	dialoguemod "github.com/wake/purdex/internal/module/dialogue"
	fleetmod "github.com/wake/purdex/internal/module/fleet"
	fsmod "github.com/wake/purdex/internal/module/fs"
	gatemod "github.com/wake/purdex/internal/module/gate"
	gitmod "github.com/wake/purdex/internal/module/git"
	hostconfigmod "github.com/wake/purdex/internal/module/hostconfig"
	hosttransfermod "github.com/wake/purdex/internal/module/hosttransfer"
	jobnotifymod "github.com/wake/purdex/internal/module/jobnotify"
	jobsmod "github.com/wake/purdex/internal/module/jobs"
	"github.com/wake/purdex/internal/module/logs"
	loopbackmod "github.com/wake/purdex/internal/module/loopback"
	modeventsmod "github.com/wake/purdex/internal/module/modevents"
	"github.com/wake/purdex/internal/module/monitor"
	"github.com/wake/purdex/internal/module/nex"
	notifymod "github.com/wake/purdex/internal/module/notify"
	peersmod "github.com/wake/purdex/internal/module/peers"
	poolmod "github.com/wake/purdex/internal/module/pool"
	profilesmod "github.com/wake/purdex/internal/module/profiles"
	pushmod "github.com/wake/purdex/internal/module/push"
	quotamod "github.com/wake/purdex/internal/module/quota"
	readsmod "github.com/wake/purdex/internal/module/reads"
	resourcesmod "github.com/wake/purdex/internal/module/resources"
	"github.com/wake/purdex/internal/module/session"
	teammod "github.com/wake/purdex/internal/module/team"
	watchmod "github.com/wake/purdex/internal/module/watch"
	wwdalertsmod "github.com/wake/purdex/internal/module/wwdalerts"
	"github.com/wake/purdex/internal/quota"
	"github.com/wake/purdex/internal/store"
	"github.com/wake/purdex/internal/tmux"
	"github.com/wake/purdex/internal/tmux/control"
	"github.com/wake/purdex/internal/tmuxenv"
	"lab.protype.tw/wake/nexen/hostcred"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintf(os.Stderr, "Usage: pdx <command> [flags]\n")
		fmt.Fprintf(os.Stderr, "Commands: serve, start, stop, status, statusline-proxy, hook, setup, token, peers, msg, lead, adopt, release, spawn, kill, compact, team, names, task, report, host, test, jobs, wwd, watch, relay, ask, nex, path, version\n")
		os.Exit(1)
	}

	// The embedded Claude Code plugin reaches the CC hook installer here, so
	// internal/ never imports cmd/ (the installer only sees an fs.FS).
	agentcc.PluginSource = plugin.Files()

	switch os.Args[1] {
	case "serve":
		if plan := runServe(os.Args[2:]); plan != nil {
			reexec(plan, syscall.Exec, log.Printf, os.Exit)
		}
	case "hook":
		runHook(os.Args[2:])
	case "setup":
		runSetup(os.Args[2:])
	case "token":
		runToken(os.Args[2:])
	case "start":
		runStart(os.Args[2:])
	case "stop":
		runStop(os.Args[2:])
	case "status":
		runStatus(os.Args[2:])
	case "statusline-proxy":
		runStatuslineProxy(os.Args[2:])
	case "peers":
		runPeers(os.Args[2:])
	case "msg":
		runMsg(os.Args[2:])
	case "lead":
		runLead(os.Args[2:])
	case "adopt":
		runAdopt(os.Args[2:])
	case "release":
		runRelease(os.Args[2:])
	case "spawn":
		runSpawn(os.Args[2:])
	case "kill":
		runKill(os.Args[2:])
	case "compact":
		runCompact(os.Args[2:])
	case "host":
		runHost(os.Args[2:])
	case "test":
		runTest(os.Args[2:])
	case "entry":
		runEntry(os.Args[2:])
	case "jobs":
		runJobs(os.Args[2:])
	case "wwd":
		runWWD(os.Args[2:])
	case "watch":
		runWatch(os.Args[2:])
	case "team":
		runTeam(os.Args[2:])
	case "names":
		runNames(os.Args[2:])
	case "task":
		runTask(os.Args[2:])
	case "report":
		runReport(os.Args[2:])
	case "relay":
		runRelay(os.Args[2:])
	case "ask":
		runAsk(os.Args[2:])
	case "nex":
		runNexMain(os.Args[2:])
	case "path":
		runPath(os.Args[2:])
	case "peer-proxy":
		os.Exit(runPeerProxy())
	case "version":
		runVersion(os.Args[2:], os.Stdout)
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", os.Args[1])
		os.Exit(1)
	}
}

func runServe(args []string) *reexecPlan {
	bootStart := time.Now() // monotonic; feeds the "startup: ready in" line
	// First of all, before this image starts any child of its own (#2137): collect what the previous image left.
	reaped, survivors, listErr := reapInheritedChildren()
	if listErr != nil {
		log.Printf("startup: WARNING could not list the previous image's children (%v); the ones still running will not be collected when they end", listErr)
	}
	if reaped > 0 || len(survivors) > 0 {
		log.Printf("startup: reaped %d exited child process(es) left by the previous image, %d still running (watched until they end)", reaped, len(survivors))
	}
	if len(survivors) > 0 {
		go func() {
			n := reapSurvivors(survivors, time.Second, 0, log.Printf)
			log.Printf("startup: reaped %d more child process(es) of the previous image after they ended", n)
		}()
	}
	defer func() {
		if r := recover(); r != nil {
			home, _ := os.UserHomeDir()
			logsDir := filepath.Join(home, ".config", "pdx", "logs")
			writeCrashLog(logsDir, r, debug.Stack())
			panic(r)
		}
	}()

	// Before locale.EnsureUTF8 / tmuxenv.Prepare / nex PATH policy mutate the
	// process env: a restart must re-exec the boot command, not the mutated one.
	// The daemon is no Claude Code session (#2122): drop an inherited session identity first, so the re-exec plan
	// below captures the clean environment too.
	boot, bootErr := captureCleanReexecPlan(os.Executable, os.Args)

	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	cfgPath := fs.String("config", "", "path to config.toml (default: ~/.config/pdx/config.toml)")
	bindOverride := fs.String("bind", "", "override bind address")
	portOverride := fs.Int("port", 0, "override port")
	quick := fs.Bool("quick", false, "quick setup mode with pairing code")
	fs.Parse(args)

	// 0. Locale — tmux sanitises TAB out of -F output under a non-UTF-8
	// client locale, which breaks every tab-separated parser below, and
	// the tmux server we may spawn inherits this env. Must precede any
	// tmux exec (GetTmuxInstance, hook install).
	switch r := locale.EnsureUTF8(); r.Action {
	case locale.Set:
		log.Printf("locale: no UTF-8 locale in environment, exported LANG=%s", r.Value)
	case locale.Warned:
		log.Printf("locale: WARNING %s=%q is not UTF-8; tmux output parsing will break", r.Source, r.Value)
	}

	// 0b. tmux environment — the daemon execs `tmux` by bare name in ~35
	// places and must not inherit the socket of whatever pane it was started
	// from. Same constraint as the locale step: it must precede every tmux
	// exec, the earliest of which is reached through module init and the
	// first /api/info (config.GetTmuxInstance), not through config.Load.
	//
	// It also has to run before nex's PATH policy, which snapshots PATH at
	// Init and restores that snapshot on soft-fail: taking this slot means
	// the snapshot already contains our repair, so a nex failure cannot
	// undo it.
	tenv := tmuxenv.Prepare()
	switch tenv.Action {
	case tmuxenv.Appended:
		log.Printf("tmux: not on PATH, appended %s (using %s)", tenv.AddedDir, tenv.Resolved)
	case tmuxenv.NotFound:
		log.Printf("tmux: ERROR not found on PATH nor in %s — sessions, terminals and monitoring will fail until tmux is installed or PATH is fixed (see `pdx path`)", tenv.ProbedList())
	}
	if tenv.DroppedTMUX {
		log.Printf("tmux: started from inside a tmux pane; dropped inherited $TMUX so this daemon addresses the default socket, not that pane's server")
	}

	// 1. Load config, inside the start-up gate that also takes the config file's run lock (#2562)
	cfg, runLock, err := openConfigGate(*cfgPath, log.Printf)
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	if *bindOverride != "" {
		cfg.Bind = *bindOverride
	}
	if *portOverride != 0 {
		cfg.Port = *portOverride
	}

	if err := os.MkdirAll(cfg.DataDir, 0755); err != nil {
		log.Fatalf("data dir: %v", err)
	}

	resolvedCfgPath := *cfgPath
	if resolvedCfgPath == "" {
		resolvedCfgPath = filepath.Join(cfg.DataDir, "config.toml")
	}
	// Acquire PID file lock (for pdx start/stop/status). A held lock means
	// another daemon already owns this data_dir, so refuse to start rather
	// than run two daemons against the same SQLite files.
	pidPath := filepath.Join(cfg.DataDir, "pdx.pid")
	var pidFile *os.File
	if v, ok := os.LookupEnv(pidLockFDEnv); ok {
		// Unset either way: children (tmux, nex turns) must not see a stale fd number.
		os.Unsetenv(pidLockFDEnv)
		if f, err := adoptPidLock(v, pidPath, os.Getpid()); err != nil {
			log.Printf("pid lock: inherited fd not adopted (%v); acquiring", err)
		} else {
			log.Printf("pid lock: adopted from the previous image")
			pidFile = f
		}
	}
	if pidFile == nil {
		pidFile = mustAcquirePidLock(pidPath, os.Getpid(), log.Fatalf)
	}
	handingOff := false
	defer func() {
		if !handingOff {
			releasePidLock(pidFile, pidPath)
			if runLock != nil {
				runLock.Close()
			}
		}
	}()

	// 1b. Ensure stable host ID. After the pid lock (#2556): a second daemon that is refused above never touches the config
	// file, and nothing before this point uses the host id.
	hostID, err := config.EnsureHostID(&cfg, resolvedCfgPath)
	if err != nil {
		log.Printf("host_id: %v (running without stable host ID)", err)
	} else {
		log.Printf("host_id: %s", hostID)
	}

	// The daemon's log is bounded (#2163): size-rotated and compressed, only when its stdout/stderr is that file. After
	// the pid lock, so only the daemon that owns this data_dir renames or compresses anything; stopped (and its
	// compression waited for, bounded) before the in-place exec.
	stopLogRotation := newLogRotator(filepath.Join(cfg.DataDir, "logs", "pdx.log"), log.Printf).start()
	defer stopLogRotation()

	// Files of modules that no longer exist (sync.db, device_state.db + -wal/-shm; #1303).
	// After the PID lock, so only the daemon that owns this data_dir touches it.
	removeLegacyDataFiles(cfg.DataDir, log.Printf)

	// What the previous image's restart shutdown could not clean up (spec
	// D13); consumed here so /api/info reports it once, for this boot.
	lastShutdown, lsErr := takeLastShutdown(cfg.DataDir)
	if lsErr != nil {
		log.Printf("last shutdown: record problem (%v)", lsErr)
	}
	if lastShutdown != nil {
		log.Printf("last shutdown: %d error(s) recorded by the previous image", len(lastShutdown.Errors))
	}

	// Register token for crash log redaction
	if cfg.Token != "" {
		setRedactTokens([]string{cfg.Token})
	}

	// 2. Open MetaStore
	meta, err := store.OpenMeta(filepath.Join(cfg.DataDir, "meta.db"))
	if err != nil {
		log.Fatalf("meta store: %v", err)
	}
	defer meta.Close()

	// 2b. Open AgentEventStore
	agentEvents, err := store.OpenAgentEvent(filepath.Join(cfg.DataDir, "agent_events.db"))
	if err != nil {
		log.Fatalf("agent event store: %v", err)
	}
	defer agentEvents.Close()

	// 3. Create tmux executor
	tx, ctl := newTmuxExecutor(os.Getenv)

	// 4. Create Core with config + tmux
	c := core.New(core.CoreDeps{
		Config: &cfg,
		Tmux:   tx,
	})
	c.LastShutdown = lastShutdown

	// POST /api/daemon/restart → restartCh → serveAndWait runs the normal
	// shutdown; the re-exec happens in main once this function's defers
	// (stores, pid lock) have run. No boot plan → no hook → the endpoint
	// answers 503 rather than accepting a restart nothing can perform.
	restartCh := make(chan struct{}, 1)
	if bootErr != nil {
		log.Printf("restart: unavailable (%v)", bootErr)
	} else {
		c.SetRestartHook(func() {
			select {
			case restartCh <- struct{}{}:
			default:
			}
		})
	}

	// Set config path for persistence via PUT /api/config
	c.CfgPath = resolvedCfgPath

	// Phase 5a: Pairing initialization
	if err := initPairing(c, &cfg, resolvedCfgPath, *quick); err != nil {
		log.Fatalf("pairing: %v", err)
	}

	// 5. Add modules (order doesn't matter — topoSort handles dependencies)
	if err := registerServeModules(c, meta, agentEvents); err != nil {
		log.Fatalf("serve modules: %v", err)
	}
	if c.Cfg.Dev.Update {
		repoRoot := c.Cfg.Dev.RepoRoot
		if repoRoot == "" {
			wd, err := os.Getwd()
			if err != nil {
				log.Fatalf("dev module: cannot determine repo root: %v", err)
			}
			repoRoot = wd
		}
		c.AddModule(dev.New(repoRoot).WithExtraPath(c.Cfg.Dev.ExtraPath))
	}

	// 6. Init all modules
	initStart := time.Now()
	if err := c.InitModules(); err != nil {
		log.Fatalf("core init: %v", err)
	}
	initDur := time.Since(initStart)

	// 7. Create shared http.ServeMux and register routes
	mux := http.NewServeMux()
	c.RegisterCoreRoutes(mux)
	c.RegisterRoutes(mux)

	// Context for background goroutines (modules).
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 8. Start modules (session resets stale modes, cc starts poller, agent registers snapshot)
	startStart := time.Now()
	if err := c.StartModules(ctx); err != nil {
		log.Fatalf("core start: %v", err)
	}
	startDur := time.Since(startStart)
	if ctl != nil {
		ctl.Start(ctx) // after StartModules so the session watcher's subscription is in place
	}

	// 9. Apply middleware chain and start HTTP server
	// Health endpoint bypasses auth (used for connection testing).
	// It still needs CORS so cross-origin SPA requests succeed.
	// /api/peers gets its own chain (PeerAuth, no TokenAuth) so a
	// configured peer host's inbound token can authenticate.
	outerMux := newOuterHandler(c, mux, mux, cfg.Allow)

	addr := fmt.Sprintf("%s:%d", cfg.Bind, cfg.Port)
	srv := newHTTPServer(addr, outerMux)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	log.Print(startupReadyLine(time.Since(bootStart), initDur, startDur, execstat.Take()))
	log.Printf("pdx daemon listening on %s", addr)
	listener, err := listenWithReuseAddr(addr)
	if err != nil {
		log.Fatalf("bind %s: %v", addr, err)
	}
	// 10. Serve until a signal or a Serve failure, then run the full
	// shutdown sequence (cancel → StopModules → Shutdown/Close →
	// CloseModules) and only return once it has finished, so the deferred
	// store close and PID-lock release registered above run against closed
	// modules.
	err = serveAndWait(srv, listener, sigCh, restartCh, cancel, c, core.ShutdownBudget, log.Printf, os.Exit, withInflight(processInflight))
	if errors.Is(err, errRestart) {
		if restartStillWanted(sigCh, func() { signal.Stop(sigCh) }, log.Printf) {
			// The restart goes ahead despite cleanup errors; leave a record
			// so the new image can report them (spec D13).
			var rr *restartRequested
			if errors.As(err, &rr) {
				log.Print(shutdownDoneLine(rr.elapsed))
			}
			if rr != nil && len(rr.warnings) > 0 {
				if werr := writeLastShutdown(cfg.DataDir, rr.warnings, time.Now()); werr != nil {
					log.Printf("last shutdown: not recorded (%v)", werr)
				}
			}
			// Keep the pid lock held through the exec: the new image adopts it.
			// reexec clears close-on-exec right before the exec.
			handingOff = true
			boot.overrideExecPath(c.RestartExecPath(), log.Printf)
			boot.env = append(boot.env, pidLockEnvEntry(pidFile))
			boot.lock = pidFile // keeps the *os.File (and its fd) alive until exec
			if runLock != nil { // the config file's run lock goes the same way (#2562)
				boot.env = append(boot.env, runLockEnvEntry(runLock))
				boot.runLock = runLock
			}
			return boot
		}
		return nil
	}
	if err != nil {
		log.Printf("server error: %v", err)
	}
	return nil
}

func registerServeModules(c *core.Core, meta *store.MetaStore, agentEvents *store.AgentEventStore) error {
	sessionMod := session.NewSessionModule(meta)
	if meta != nil { // a nil store (tests) must stay a nil interface: no title is set then
		sessionMod.SetLaunchTitles(meta.PeerLabels())
	}
	c.AddModule(sessionMod)
	// The mod event channel publishes its stream registry at Init, before
	// the agent module, which will subscribe to it (interface U1-2).
	c.AddModule(modeventsmod.New())
	agentMod, err := agent.New(agentEvents)
	if err != nil {
		return err
	}
	c.AddModule(agentMod)
	// A nil meta store (tests) must stay a nil AuditStore, not a typed-nil
	// *PeerMessageStore inside the interface: peers treats nil as
	// "audit unavailable" and refuses every delivery.
	var audit peersmod.AuditStore
	var titles peersmod.TitleStore
	var titleMover teammod.TitleMover
	if meta != nil {
		audit = meta.PeerMessages()
		titles = meta.PeerLabels()
		titleMover = meta.PeerLabels()
	}
	peersMod := peersmod.New(audit, titles)
	if meta != nil {
		// Registry names of live sessions, kept for the conversation list's
		// title fallback after the session ends.
		peersMod.WithNameSink(meta.ConversationNames())
		// Each conversation's pdx-assigned virtual name (Peer Address v5),
		// falling back on the recorded registry names for a base.
		peersMod.WithPeerNames(meta.PeerNames(), meta.ConversationNames())
		// A new conversation's name ends in a free name from the 30-name pool
		// instead of two ref characters (name pool spec); deploy every host
		// together, uniqueness across hosts holds only when all run it.
		peersMod.WithNamePool(peersmod.RandomNamePicker())
		// The picking rules read who has been a lead and who worked with whom (name pool v2 spec §6.2).
		peersMod.WithNameHistory(meta.NameHistory())
		// ...and the codes the other hosts publish in their envelopes (names.familiar): the module's own snapshot of them.
		peersMod.WithFamiliarSource(peersMod)
	}
	c.AddModule(peersMod)
	// resources samples the host on its own ticker; it reads the session
	// roots from the peers origin resolver, so it comes after peers.
	c.AddModule(resourcesmod.New())
	c.AddModule(watchmod.New())
	c.AddModule(gatemod.New())      // the gate's decision history (A1)
	c.AddModule(poolmod.New())      // the resource pool, read from the local wwd (WWD-2a)
	c.AddModule(jobsmod.New())      // the pool's jobs, read from the local wwd (WWD-2e)
	c.AddModule(jobnotifymod.New()) // tells a job's submitter when it ends (WWD-3f)
	c.AddModule(fleetmod.New())     // the fleet status: primary / standby roles (F-1b2)
	c.AddModule(wwdalertsmod.New()) // delivers the wwd host alerts: the fleet primary pushes them through the push module (WWD-8a-1c)
	c.AddModule(fsmod.New())
	c.AddModule(logs.New())
	c.AddModule(loopbackmod.New()) // the tunnel into this host's own loopback (browser dev sites)
	// conversation serves GET /api/conversations/{provider}/{session_id}; its resolver consults the conversation
	// index when there is one (nil meta store in tests: the bounded lookup only).
	convMod := conversationmod.New()
	if meta != nil {
		convMod.WithIndex(meta.Conversations())
	}
	c.AddModule(convMod)
	c.AddModule(gitmod.New()) // what the conversation's agent changed: git status and worktrees of its directory
	c.AddModule(profilesmod.New())
	c.AddModule(hostconfigmod.New())
	c.AddModule(hosttransfermod.New())
	c.AddModule(backupmod.New())
	c.AddModule(monitor.New())
	c.AddModule(codexbroker.New())
	// team depends on peers (the origin resolver) and hostconfig (the relay
	// switches); InitModules topo-sorts. The title mover is meta.db's
	// peer_labels (nil in tests: titles then stay on the old session id).
	c.AddModule(teammod.New().WithTitles(titleMover))

	c.CfgMu.RLock()
	nexEnabled := c.Cfg.Nex.Enabled
	c.CfgMu.RUnlock()
	if nexEnabled {
		nexMod := nex.New()
		// A nil meta store (tests) leaves the conversation listing off: its
		// Conversations() would dereference it.
		if meta != nil {
			nexMod.WithConversationIndex(meta.Conversations()).
				WithConversationNames(meta.ConversationNames())
		}
		c.AddModule(nexMod)
	} else {
		log.Printf("nex: disabled")
	}

	// push is mounted only when [push] names an APNs directory (boot-only: spec §3), so its routes and the push.v1
	// capability exist only then. A key that cannot be loaded soft-fails the module (it reports init_error through
	// /api/info and serves nothing) instead of stopping the daemon: push is not a required feature.
	c.CfgMu.RLock()
	pushDir := c.Cfg.PushAPNsDir()
	c.CfgMu.RUnlock()
	if pushDir != "" {
		c.AddModule(pushmod.New())
	} else {
		log.Printf("push: disabled")
	}

	// devices (paired phones' tokens, QR pairing spec §3) is always mounted: it costs one small file and serves nothing
	// until a Mac mints a token. A store that cannot be opened soft-fails the module (no route, no capability).
	c.AddModule(devicesmod.New())

	// notify (the groups the App writes back for the notification title, notify-title spec §3.2) is always mounted: one small file, it
	// soft-fails like devices, and the title is the Mac's too, so it does not wait for APNs. The agent module's labeler asks it.
	c.AddModule(notifymod.New())

	// quota (the usage windows Claude Code's statusLine carries, quota spec §8 phase 1) is always mounted: one small file, and it
	// soft-fails like notify. The agent module hands it each statusline post through the registry.
	// Phase 2: it also asks Claude, Codex, Grok and Gemini for the quota with the login of the system default directories, but only while someone
	// watches. hostcred.RunSecurity (the keychain read) is wired here and nowhere else.
	home, _ := os.UserHomeDir()
	c.CfgMu.RLock()
	hostID := c.Cfg.HostID
	c.CfgMu.RUnlock()
	// accounts (the extra Claude and Codex logins, spec §6) is mounted next to it; it types the keychain read the same way.
	c.AddModule(accountsmod.New(home, c.Tmux, hostcred.RunSecurity))
	c.AddModule(quotamod.New(home,
		quota.NewClaude(home, filepath.Join(home, ".claude"), hostID, hostcred.RunSecurity),
		quota.NewCodex(filepath.Join(home, ".codex"), hostID),
		quota.NewGrok(filepath.Join(home, ".grok"), hostID),
		quota.NewGemini(home, hostID)))

	// dialogue (what was said in every Claude Code session, as plain-text files, spec 2026-11-01-session-dialogue-log) is always
	// mounted: one small db, and it soft-fails like the workbook. It reads the agent's turn ends and the conversation's turns.
	c.AddModule(dialoguemod.New())

	// reads (badge spec §7, read sync) is always mounted: it keeps only memory. It serves POST /api/sessions/{code}/read and the
	// reads=v1 frames; the push module reads its feed.
	c.AddModule(readsmod.New())

	return nil
}

// newTmuxExecutor builds the executor; PDX_TMUX_CONTROL=off keeps every read on fork.
func newTmuxExecutor(getenv func(string) string) (*tmux.RealExecutor, *control.Conn) {
	if getenv("PDX_TMUX_CONTROL") == "off" {
		execstat.SetGaugeText("tmux-control", "disabled:env")
		return tmux.NewRealExecutor(), nil
	}
	ctl := control.New(control.Options{Bin: "tmux"})
	config.SetTmuxInstanceSource(ctl.Generation)
	return tmux.NewRealExecutor(tmux.WithControl(ctl)), ctl
}
