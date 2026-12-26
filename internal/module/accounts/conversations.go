package accounts

import (
	"database/sql"
	"errors"
	"log"
	"os"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	convLimit    = 5000
	convInterval = 30 * time.Second
	convStopWait = 2 * time.Second
)

// convWriteSeam lets a test wrap the disk write; it is read once, before the writer starts.
var convWriteSeam func(real func([]convRow) error) func([]convRow) error

type convRow struct{ sessionID, provider, id string }

// conversations remembers which account each conversation last ran under. Noting one never touches the disk: the hook that
// reports it waits on nothing, and the one writer goroutine takes the batch from the pending map.
type conversations struct {
	mu      sync.Mutex
	written map[string]convRow // what is on disk, as far as the cache knows: cleared when it reaches the limit (see flush)
	closing bool               // close has begun: a note now would sit in a queue nobody writes
	pending map[string]convRow // the newest not yet written, one per conversation
	kick    chan struct{}
	stop    chan struct{}
	done    chan struct{}
	db      *sql.DB
	write   func([]convRow) error // a seam
	limit   int
	every   time.Duration
	once    sync.Once
}

func openConversations(path string) (*conversations, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, errors.New("open conversations db: cannot create the file")
	}
	f.Close()
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, errors.New("open conversations db: cannot restrict the file")
	}
	db, err := sql.Open("sqlite", path+"?_pragma=journal_mode(wal)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, errors.New("open conversations db")
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS conversations (
		session_id TEXT PRIMARY KEY, provider TEXT NOT NULL, account_id TEXT NOT NULL, at INTEGER NOT NULL)`); err != nil {
		db.Close()
		return nil, errors.New("open conversations db: cannot migrate")
	}
	c := &conversations{written: map[string]convRow{}, pending: map[string]convRow{}, kick: make(chan struct{}, 1),
		stop: make(chan struct{}), done: make(chan struct{}), db: db, limit: convLimit, every: convInterval}
	c.write = c.writeDB
	return c, nil
}

func (c *conversations) start() { go c.loop() }

func (c *conversations) loop() {
	defer close(c.done)
	t := time.NewTicker(c.every)
	defer t.Stop()
	for {
		select {
		case <-c.kick:
		case <-t.C:
		case <-c.stop:
			c.flush()
			return
		}
		c.flush()
	}
}

// note queues one conversation's account; it is cheap when nothing changed.
func (c *conversations) note(r convRow) {
	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return
	}
	// While a record is queued the disk may be about to change under us, so only an empty queue lets "same as written" stop here.
	if _, queued := c.pending[r.sessionID]; !queued && c.written[r.sessionID] == r {
		c.mu.Unlock()
		return
	}
	c.pending[r.sessionID] = r
	c.mu.Unlock()
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func (c *conversations) flush() {
	c.mu.Lock()
	batch := make([]convRow, 0, len(c.pending))
	for _, r := range c.pending {
		batch = append(batch, r)
	}
	c.mu.Unlock()
	if len(batch) == 0 {
		return
	}
	if err := c.write(batch); err != nil {
		log.Printf("[accounts] conversation records not written (%d); they stay queued", len(batch))
		return
	}
	c.mu.Lock()
	for _, r := range batch {
		c.written[r.sessionID] = r
		if c.pending[r.sessionID] == r {
			delete(c.pending, r.sessionID)
		}
	}
	// The disk drops the oldest rows past the limit. A cached row can be among them only after this run wrote that many newer
	// ones, so the cache reaching the limit is when it may be wrong: start it over, and the next note writes again.
	if len(c.written) >= c.limit {
		c.written = map[string]convRow{}
	}
	c.mu.Unlock()
}

func (c *conversations) writeDB(batch []convRow) error {
	tx, err := c.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	for _, r := range batch {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO conversations(session_id, provider, account_id, at) VALUES (?,?,?,?)`, r.sessionID, r.provider, r.id, now); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`DELETE FROM conversations WHERE session_id IN (SELECT session_id FROM conversations ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?)`, c.limit); err != nil {
		return err
	}
	return tx.Commit()
}

// lookup is the account the conversation last ran under; the queue is newer than the disk.
func (c *conversations) lookup(sessionID string) (provider, id string, ok bool) {
	c.mu.Lock()
	r, found := c.pending[sessionID]
	c.mu.Unlock()
	if found {
		return r.provider, r.id, true
	}
	err := c.db.QueryRow(`SELECT provider, account_id FROM conversations WHERE session_id = ?`, sessionID).Scan(&provider, &id)
	return provider, id, err == nil
}

// close writes what is queued (waiting at most convStopWait) and closes the file.
func (c *conversations) close() {
	c.mu.Lock()
	c.closing = true // every note before this is in pending, and the writer's last flush takes it
	c.mu.Unlock()
	c.once.Do(func() { close(c.stop) })
	select {
	case <-c.done:
		c.db.Close()
	case <-time.After(convStopWait):
	}
}
