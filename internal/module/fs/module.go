package fs

import (
	"context"
	"log"
	"net/http"

	"github.com/wake/purdex/internal/core"
	"github.com/wake/purdex/internal/module/session"
)

// FsModule exposes filesystem endpoints (list/read/write/stat/mkdir/delete/rename/search).
// `sessions` is required by handleSearch to resolve `kind: "session-cwd"` capability roots.
type FsModule struct {
	sessions session.SessionProvider
	locks    keyedMutex              // per resolved path: writes and renames
	dataDir  string                  // fs-recovery lives here; empty disables in-place overwrite
	ops      fsOps                   // failure-injection seams for tests
	maxRead  int64                   // read and decoded-write size limit; a field so tests can use small files
	watch    *watcher                // polls the files editors have open (POST /api/fs/watch)
	events   *core.EventsBroadcaster // nil in tests without a core
	rgPath   func() (string, error)  // finds ripgrep; a field so tests can force the Go walk
}

func New() *FsModule {
	m := &FsModule{maxRead: maxReadSize, watch: newWatcher(), rgPath: lookRg}
	m.watch.emit = m.emitChanged
	return m
}

func (m *FsModule) Name() string           { return "fs" }
func (m *FsModule) Dependencies() []string { return []string{"session"} }

func (m *FsModule) Init(c *core.Core) error {
	m.events = c.Events
	m.sessions = c.Registry.MustGet(session.RegistryKey).(session.SessionProvider)
	if c.Cfg != nil {
		c.CfgMu.RLock()
		m.dataDir = c.Cfg.DataDir
		c.CfgMu.RUnlock()
	}
	return nil
}

func (m *FsModule) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/fs/list", m.handleList)
	mux.HandleFunc("POST /api/fs/read", m.handleRead)
	mux.HandleFunc("POST /api/fs/write", m.handleWrite)
	mux.HandleFunc("POST /api/fs/stat", m.handleStat)
	mux.HandleFunc("POST /api/fs/mkdir", m.handleMkdir)
	mux.HandleFunc("POST /api/fs/delete", m.handleDelete)
	mux.HandleFunc("POST /api/fs/rename", m.handleRename)
	mux.HandleFunc("POST /api/fs/search", m.handleSearch)
	mux.HandleFunc("POST /api/fs/watch", m.handleWatch)
	mux.HandleFunc("POST /api/fs/tree/list", m.handleTreeList)
	mux.HandleFunc("POST /api/fs/tree/create", m.handleTreeCreate)
	mux.HandleFunc("POST /api/fs/tree/rename", m.handleTreeRename)
	mux.HandleFunc("POST /api/fs/tree/delete", m.handleTreeDelete)
}

func (m *FsModule) Start(ctx context.Context) error {
	m.watch.start(ctx)
	log.Println("[fs] endpoints enabled")
	// Listed now, handled off the start path; what is made after this belongs to live saves. No other process can be
	// mid-save here: the daemon holds the data dir's pid lock before it starts any module.
	if names := m.backupNames(); len(names) > 0 {
		go m.recoverAll(names)
	}
	if names := m.tempNames(); len(names) > 0 {
		go m.sweepTemps(names)
	}
	return nil
}

func (m *FsModule) Stop(ctx context.Context) error {
	m.watch.stop(ctx)
	return nil
}
