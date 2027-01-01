// Package callerdb is the SQLite persistence of the embedded Nexen's scoped callers (caller token spec §4): nex_callers.db,
// owner-only. Only the SHA-256 of a token is stored; the token itself is returned once, by Create.
package callerdb

import (
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/wake/purdex/internal/nexcallers"

	_ "modernc.org/sqlite"
)

var (
	ErrNotFound    = errors.New("caller not found")
	ErrBadName     = errors.New("caller name must match ^[a-z0-9][a-z0-9-]{0,31}$")
	ErrBadDir      = errors.New("caller directory must be a plain absolute path")
	ErrNameInUse   = errors.New("a live caller has this name")
	ErrDirOverlaps = errors.New("the directory is, contains or is inside a live caller's")
)

const (
	dbFileMode    = 0o600
	// The audit table came later and did not raise it: a daemon that does not know the table can use the file.
	schemaVersion = 1
	// lastUsedEvery: last_used_at is written at most this often per caller, not on every request.
	lastUsedEvery = time.Minute

	columns = `id, name, dir, models, efforts, writable_paths, max_running, max_turns_per_hour, max_turn_seconds, created_at, last_used_at, revoked_at`
)

var nameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// Spec is what a caller may do. Dir is already resolved by whoever calls Create.
type Spec struct {
	Name, Dir                                   string
	Models, Efforts, WritablePaths              []string
	MaxRunning, MaxTurnsPerHour, MaxTurnSeconds int
}

// Caller is one row, never carrying the token or its hash. Times are Unix ms, 0 when it has not happened.
type Caller struct {
	ID string
	Spec
	CreatedAt, LastUsedAt, RevokedAt int64
}

// Store is nex_callers.db.
type Store struct {
	db  *sql.DB
	now func() time.Time

	refusedMu sync.Mutex
	held      map[string]*heldRefusals // by caller

	beforeNote func() // test seam: runs before Authenticate writes last_used_at (nil in production)
}

// Open opens (or creates) the store at path.
func Open(path string, now func() time.Time) (*Store, error) {
	if err := restrict(path); err != nil {
		return nil, err
	}
	// _txlock=immediate: Create reads the live rows and then writes, so two of them must not both read first.
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=journal_mode(wal)")
	if err != nil {
		return nil, fmt.Errorf("open nex callers db: %w", err)
	}
	if err := migrate(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate nex callers db: %w", err)
	}
	return &Store{db: db, now: now, held: map[string]*heldRefusals{}}, nil
}

// restrict makes the file owner-only BEFORE SQLite opens it: the rows are hashes of credentials and the data dir is
// world-readable. SQLite gives new WAL siblings the main file's mode; ones left by an older run or a restore are tightened here.
// A symlink is refused: SQLite would keep the siblings beside its target, where nothing here looks.
func restrict(path string) error {
	if fi, err := os.Lstat(path); err == nil && !fi.Mode().IsRegular() {
		return errors.New("open nex callers db: not a regular file")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, dbFileMode)
	if err != nil {
		return errors.New("open nex callers db: cannot create the file")
	}
	f.Close()
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := os.Chmod(path+suffix, dbFileMode); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("open nex callers db: cannot restrict a file")
		}
	}
	return nil
}

func migrate(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var v int
	if err := tx.QueryRow(`PRAGMA user_version`).Scan(&v); err != nil {
		return err
	}
	if v > schemaVersion {
		return fmt.Errorf("the file has schema %d, this daemon knows %d", v, schemaVersion)
	}
	if _, err := tx.Exec(fmt.Sprintf(`
		CREATE TABLE IF NOT EXISTS callers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			token_hash BLOB NOT NULL UNIQUE,
			dir TEXT NOT NULL,
			models TEXT NOT NULL,
			efforts TEXT NOT NULL,
			writable_paths TEXT NOT NULL,
			max_running INTEGER NOT NULL,
			max_turns_per_hour INTEGER NOT NULL,
			max_turn_seconds INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			last_used_at INTEGER NOT NULL DEFAULT 0,
			revoked_at INTEGER NOT NULL DEFAULT 0
		);
		%s
		PRAGMA user_version = %d;`, auditSchema, schemaVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) Close() error {
	return errors.Join(s.writeDropped(), s.db.Close())
}

// Create registers a caller and returns it with its token, which is not stored and cannot be read again. The name and the
// directory are free among the live callers when the row is written.
func (s *Store) Create(sp Spec) (Caller, string, error) {
	if !nameRe.MatchString(sp.Name) {
		return Caller{}, "", ErrBadName
	}
	if !filepath.IsAbs(sp.Dir) || filepath.Clean(sp.Dir) != sp.Dir {
		return Caller{}, "", ErrBadDir
	}
	token, err := nexcallers.NewToken()
	if err != nil {
		return Caller{}, "", err
	}
	id, err := nexcallers.NewID()
	if err != nil {
		return Caller{}, "", err
	}
	tx, err := s.beginFree(sp.Name, sp.Dir)
	if err != nil {
		return Caller{}, "", err
	}
	defer tx.Rollback()
	c := Caller{ID: id, Spec: sp, CreatedAt: s.now().UnixMilli()}
	hash := nexcallers.Hash(token)
	if _, err := tx.Exec(`INSERT INTO callers (id, name, token_hash, dir, models, efforts, writable_paths, max_running, max_turns_per_hour, max_turn_seconds, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, c.ID, c.Name, hash[:], c.Dir, list(c.Models), list(c.Efforts), list(c.WritablePaths),
		c.MaxRunning, c.MaxTurnsPerHour, c.MaxTurnSeconds, c.CreatedAt); err != nil {
		return Caller{}, "", err
	}
	if err := tx.Commit(); err != nil {
		return Caller{}, "", err
	}
	return c, token, nil
}

// beginFree returns a transaction, which holds the write lock, in which the name and the directory are free. The directories are
// looked at before it, never in it: one on a stuck mount must not keep a revocation from being written. If the live callers
// changed meanwhile, it looks again.
func (s *Store) beginFree(name, dir string) (*sql.Tx, error) {
	for {
		seen, err := live(s.db)
		if err != nil {
			return nil, err
		}
		for _, c := range seen {
			if c.name == name {
				return nil, ErrNameInUse
			}
			if Within(c.dir, dir) || Within(dir, c.dir) {
				return nil, ErrDirOverlaps
			}
		}
		tx, err := s.db.Begin()
		if err != nil {
			return nil, err
		}
		now, err := live(tx)
		if err == nil && slices.Equal(now, seen) {
			return tx, nil
		}
		tx.Rollback()
		if err != nil {
			return nil, err
		}
	}
}

type liveCaller struct{ id, name, dir string }

func live(q interface {
	Query(string, ...any) (*sql.Rows, error)
}) ([]liveCaller, error) {
	rows, err := q.Query(`SELECT id, name, dir FROM callers WHERE revoked_at = 0 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []liveCaller
	for rows.Next() {
		var c liveCaller
		if err := rows.Scan(&c.id, &c.name, &c.dir); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// stat is os.Stat; a test seam.
var stat = os.Stat

// Within reports whether dir is parent or somewhere below it. The names are compared, and then the directories themselves: one
// directory has several names on a case-insensitive volume. Directories that are not there are known by name only.
func Within(dir, parent string) bool {
	if dir == parent || strings.HasPrefix(dir, parent+"/") {
		return true
	}
	p, err := stat(parent)
	if err != nil {
		return false
	}
	for {
		if fi, err := stat(dir); err == nil && os.SameFile(fi, p) {
			return true
		}
		up := filepath.Dir(dir)
		if up == dir {
			return false
		}
		dir = up
	}
}

// list is a string list as its column holds it, never null.
func list(v []string) string {
	if len(v) == 0 {
		return "[]"
	}
	b, _ := json.Marshal(v) // strings always marshal
	return string(b)
}

func scan(row interface{ Scan(...any) error }) (Caller, error) {
	var c Caller
	var models, efforts, writable string
	if err := row.Scan(&c.ID, &c.Name, &c.Dir, &models, &efforts, &writable, &c.MaxRunning, &c.MaxTurnsPerHour, &c.MaxTurnSeconds,
		&c.CreatedAt, &c.LastUsedAt, &c.RevokedAt); err != nil {
		return Caller{}, err
	}
	for _, f := range []struct {
		raw string
		to  *[]string
	}{{models, &c.Models}, {efforts, &c.Efforts}, {writable, &c.WritablePaths}} {
		if err := json.Unmarshal([]byte(f.raw), f.to); err != nil {
			return Caller{}, fmt.Errorf("caller %s: a list column is not JSON", c.ID)
		}
	}
	return c, nil
}

// List is every caller, revoked ones included, oldest first.
func (s *Store) List() ([]Caller, error) {
	rows, err := s.db.Query(`SELECT ` + columns + ` FROM callers ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Caller{}
	for rows.Next() {
		c, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// Get is one caller, revoked or not. ErrNotFound means there is no such row; any other error says nothing about that.
func (s *Store) Get(id string) (Caller, error) {
	c, err := scan(s.db.QueryRow(`SELECT `+columns+` FROM callers WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return Caller{}, ErrNotFound
	}
	return c, err
}

// Revoke ends a caller's token now. False means it was revoked before.
func (s *Store) Revoke(id string) (bool, error) {
	res, err := s.db.Exec(`UPDATE callers SET revoked_at = ? WHERE id = ? AND revoked_at = 0`, s.now().UnixMilli(), id)
	if err != nil {
		return false, err
	}
	if n, err := res.RowsAffected(); err != nil || n > 0 {
		return n > 0, err
	}
	_, err = s.Get(id)
	return false, err
}

// Authenticate finds the live caller a token belongs to. It compares with every live hash and decides after the last one, in
// constant time each. A database that cannot be read lets nobody in.
func (s *Store) Authenticate(token string) (Caller, bool) {
	if !nexcallers.IsToken(token) {
		return Caller{}, false
	}
	id, ok := s.match(nexcallers.Hash(token))
	if !ok {
		return Caller{}, false
	}
	c, err := s.Get(id)
	if now := s.now().UnixMilli(); err == nil && c.RevokedAt == 0 && now-c.LastUsedAt >= lastUsedEvery.Milliseconds() {
		if s.beforeNote != nil {
			s.beforeNote()
		}
		// Best effort: a failed note must not refuse a valid token. The conditions are repeated in the statement because other
		// requests, or a revocation, may have come first; and it can wait for the write lock, so the row is read again after it.
		_, _ = s.db.Exec(`UPDATE callers SET last_used_at = ? WHERE id = ? AND revoked_at = 0 AND last_used_at <= ?`, now, id, now-lastUsedEvery.Milliseconds())
		c, err = s.Get(id)
	}
	if err != nil || c.RevokedAt != 0 {
		return Caller{}, false
	}
	return c, true
}

func (s *Store) match(want [32]byte) (string, bool) {
	rows, err := s.db.Query(`SELECT id, token_hash FROM callers WHERE revoked_at = 0`)
	if err != nil {
		return "", false
	}
	defer rows.Close()
	found := ""
	for rows.Next() {
		var id string
		var hash []byte
		if rows.Scan(&id, &hash) != nil {
			return "", false
		}
		if subtle.ConstantTimeCompare(hash, want[:]) == 1 {
			found = id
		}
	}
	return found, rows.Err() == nil && found != ""
}
