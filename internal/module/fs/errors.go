package fs

import (
	"errors"
	"io/fs"
	"net/http"
	"syscall"
)

// fsErrorCode maps an OS error to the stable code clients branch on and the
// HTTP status that goes with it. ENOTDIR is not_found here; handleList
// distinguishes "listing a file" itself because only it knows the intent.
func fsErrorCode(err error) (string, int) {
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		return "too_large", http.StatusRequestEntityTooLarge
	case errors.Is(err, errChanged):
		return "changed", http.StatusConflict
	case errors.Is(err, errMissing):
		return "missing", http.StatusConflict
	case errors.Is(err, errIntoSelf):
		return "invalid_request", http.StatusBadRequest
	case errors.Is(err, errNotRegular):
		return "not_regular", http.StatusBadRequest
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return "not_found", http.StatusNotFound
	case errors.Is(err, fs.ErrPermission):
		return "permission_denied", http.StatusForbidden
	case errors.Is(err, fs.ErrExist), errors.Is(err, syscall.ENOTEMPTY):
		return "exists", http.StatusConflict
	case errors.Is(err, syscall.EISDIR):
		return "is_directory", http.StatusBadRequest
	case errors.Is(err, syscall.ENXIO), errors.Is(err, syscall.EOPNOTSUPP):
		// write-open of a FIFO with no reader, or of a unix socket (macOS)
		return "not_regular", http.StatusBadRequest
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		return "no_space", http.StatusInsufficientStorage
	}
	return "io_error", http.StatusInternalServerError
}

func fsError(w http.ResponseWriter, err error) {
	code, status := fsErrorCode(err)
	jsonError(w, err.Error(), status, code)
}

// badBody reports an undecodable request body; a body past the size cap is
// too_large, not a malformed one.
func badBody(w http.ResponseWriter, err error) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		fsError(w, err)
		return
	}
	jsonError(w, "invalid request body", http.StatusBadRequest, "invalid_request")
}
