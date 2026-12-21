package fs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
)

func (m *FsModule) tempRecordDir() string { return filepath.Join(m.dataDir, "fs-temp") }

// newTemp picks a temp name beside target, which is independent of the original name: a name near NAME_MAX would not
// fit a prefix and suffix. The path is recorded first so a killed daemon can still find it; release drops the record
// once the temp file is gone. A record that cannot be written never fails the save.
// shortcut: the record is not fsynced, it guards against a killed process and not a power cut.
func (m *FsModule) newTemp(target string) (path string, release func()) {
	var b [8]byte
	rand.Read(b[:])
	id := hex.EncodeToString(b[:])
	path = filepath.Join(filepath.Dir(target), ".pdx-"+id)
	if m.dataDir == "" || os.MkdirAll(m.tempRecordDir(), 0o700) != nil {
		return path, func() {}
	}
	rec := filepath.Join(m.tempRecordDir(), id)
	if os.WriteFile(rec, []byte(path), 0o600) != nil {
		os.Remove(rec)
		return path, func() {}
	}
	return path, func() {
		if _, err := os.Lstat(path); errors.Is(err, fs.ErrNotExist) {
			os.Remove(rec)
		}
	}
}

// tempNames lists the records present now; later ones belong to live saves.
func (m *FsModule) tempNames() []string {
	if m.dataDir == "" {
		return nil
	}
	es, _ := os.ReadDir(m.tempRecordDir())
	var names []string
	for _, e := range es {
		names = append(names, e.Name())
	}
	return names
}

// sweepTemps deletes the exact temp files that records name, never anything found by a name pattern.
func (m *FsModule) sweepTemps(names []string) {
	for _, n := range names {
		rec := filepath.Join(m.tempRecordDir(), n)
		f, err := os.Open(rec)
		if err != nil {
			continue
		}
		b, _ := io.ReadAll(io.LimitReader(f, 8192))
		f.Close()
		p := string(b)
		if !filepath.IsAbs(p) || filepath.Base(p) != ".pdx-"+n {
			log.Printf("[fs] temp record %s does not name a temp file, kept: %q", n, p)
			continue
		}
		fi, err := os.Lstat(p)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			// an unmounted volume also looks like this: keep the record until its folder is back
			if _, derr := os.Stat(filepath.Dir(p)); derr == nil {
				os.Remove(rec)
			} else {
				log.Printf("[fs] temp file not checked, folder unavailable: %s", p)
			}
		case err != nil || !fi.Mode().IsRegular():
			log.Printf("[fs] temp record points at something that is not a regular file, kept: %s", p)
		case os.Remove(p) != nil:
			log.Printf("[fs] temp file could not be removed, record kept: %s", p)
		default:
			os.Remove(rec)
		}
	}
}
