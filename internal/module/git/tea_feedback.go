package git

import (
	"cmp"
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"
)

const (
	teaFeedbackTotal = 30 * time.Second // one feedback, from when it holds its slot
	maxTeaReviews    = 5                // with the list of reviews, at most six `tea api` a feedback
)

type giteaReview struct {
	ID       int64  `json:"id"`
	State    string `json:"state"`
	Comments int    `json:"comments_count"`
}

type giteaComment struct {
	ID   int64  `json:"id"`
	Body string `json:"body"`
	User *struct {
		Login string `json:"login"`
	} `json:"user"`
	Resolver    *struct{} `json:"resolver"`
	Path        string    `json:"path"`
	Position    int       `json:"position"`          // the line on the new side; 0: the comment is on the old side
	OldPosition int       `json:"original_position"` // the line there
	URL         string    `json:"html_url"`
	Created     time.Time `json:"created_at"`
}

// feedback asks, one after the other, for the reviews of the pull request and for the line comments of the newest
// maxTeaReviews that have any; any failure fails the whole. Failed checks go out without a log, no thread is ever outdated.
func (t *teaRunner) feedback(ctx context.Context, login teaLogin, owner, repo string, rv *Review) (*Feedback, error) {
	ctx, cancel := context.WithTimeout(ctx, orDefault(t.feedbackTotal, teaFeedbackTotal))
	defer cancel()
	fb := emptyFeedback("gitea")
	fb.PR = &FeedbackPR{Number: rv.PR.Number, URL: cleanURL(rv.PR.URL)}
	root := "repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/pulls/" + strconv.Itoa(rv.PR.Number) + "/reviews"

	var reviews []giteaReview
	// shortcut: the server lists oldest first and only the first 50 are read; page to the end if a pull request gets more.
	if err := t.get(ctx, login, "tea.reviews", root+"?limit=50", &reviews); err != nil {
		return nil, err
	}
	if reviews == nil { // `null` decodes without an error and is not a list
		logTea("tea.reviews", errProviderFailed, http.StatusOK, 0)
		return nil, errProviderFailed
	}
	reviews = slices.DeleteFunc(reviews, func(r giteaReview) bool { return r.ID <= 0 || r.Comments <= 0 || r.State == "PENDING" })
	slices.SortFunc(reviews, func(a, b giteaReview) int { return cmp.Compare(b.ID, a.ID) })

	var threads []Thread
	for _, r := range reviews[:min(len(reviews), maxTeaReviews)] {
		var comments []*giteaComment
		if err := t.get(ctx, login, "tea.comments", root+"/"+strconv.FormatInt(r.ID, 10)+"/comments", &comments); err != nil {
			return nil, err
		}
		// without its time a reply could sort first and decide whether the thread is resolved
		untimed := slices.ContainsFunc(comments, func(c *giteaComment) bool { return c != nil && c.Created.IsZero() })
		if comments == nil || untimed {
			logTea("tea.comments", errProviderFailed, http.StatusOK, 0)
			return nil, errProviderFailed
		}
		threads = append(threads, giteaThreads(comments)...)
	}
	fb.Threads, fb.ThreadsOmitted = capThreads(threads)

	if rv.Checks != nil {
		failing, omitted := shownFailing(rv.Checks)
		fb.ChecksOmitted = omitted
		for _, c := range failing {
			fb.Checks = append(fb.Checks, feedbackCheck(c))
		}
	}
	return fb, nil
}

// giteaThreads groups one review's comments by file, side and line, in the order the threads were started. The API names no
// thread; one whose first comment has a resolver is resolved (a reply never carries it) and is left out.
func giteaThreads(comments []*giteaComment) []Thread {
	comments = slices.DeleteFunc(comments, func(c *giteaComment) bool { return c == nil })
	slices.SortFunc(comments, func(a, b *giteaComment) int { // the server's order is random
		return cmp.Or(a.Created.Compare(b.Created), cmp.Compare(a.ID, b.ID))
	})
	type at struct {
		path string
		old  bool
		line int
	}
	var order []at
	byPlace := map[at][]*giteaComment{}
	for _, c := range comments {
		k := at{path: c.Path, line: c.Position}
		if c.Position == 0 {
			k.old, k.line = true, c.OldPosition
		}
		if byPlace[k] == nil {
			order = append(order, k)
		}
		byPlace[k] = append(byPlace[k], c)
	}
	var out []Thread
	for _, k := range order {
		cs := byPlace[k]
		if cs[0].Resolver != nil {
			continue
		}
		th := Thread{Line: k.line, URL: cleanURL(cs[0].URL), Comments: []Comment{}}
		th.Path, _ = clean(k.path, maxPath, 1)
		for _, c := range cs[:min(len(cs), maxThreadComment)] {
			author := ""
			if c.User != nil {
				author = c.User.Login
			}
			th.Comments = append(th.Comments, cleanComment(author, c.Body))
		}
		th.CommentsOmitted = len(cs) - len(th.Comments)
		out = append(out, th)
	}
	return out
}
