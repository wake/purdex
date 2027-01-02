package redact

import "regexp"

// urlUserinfo is what stands before the @ of a URL. Of http(s) all of it goes, as a token is often given as the user alone; of another
// scheme only the password does (ssh://git@host is no secret). It runs to the last @ before a slash or a space, since real passwords
// hold an @, ? or # that was not encoded.
var urlUserinfo = regexp.MustCompile(`(?i)(\bhttps?://|[a-z][a-z0-9+.-]*://[^/\s:@]*:)[^/\s]*@`)

// Text returns what a command printed, as it may leave this host: the credentials of its URLs are replaced, and then what String
// replaces. Mask before cutting the text: a cut inside a URL leaves a password nothing tells apart. A ? or # with an @ after it and no
// slash before (https://host?mail=a@b) reads as a password too, and the host goes with it.
// shortcut: a password with a raw slash, and a short secret outside a URL's userinfo (a query, a Basic header), are missed; add a pattern
// when a tool is seen to print one.
func Text(s string) string {
	return String(urlUserinfo.ReplaceAllString(s, "${1}"+Mask+"@"))
}
