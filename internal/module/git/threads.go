package git

import (
	"context"
	"encoding/json"
	"log"
	"sort"
	"strconv"
)

const (
	maxThreads       = 20
	maxThreadComment = 3
	maxPath          = 300
	maxAuthor        = 80
	maxBody          = 800
	maxBodyLines     = 15
)

// threadsQuery is the one gh api call of this module: read-only, a constant, its values passed as variables.
const threadsQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(last:100){nodes{isResolved isOutdated path line originalLine comments(first:10){totalCount nodes{isMinimized author{login} body url}}}}}}}`

// Thread is an unresolved review conversation on a line of the diff; Line is the original line when the code moved on (Outdated).
type Thread struct {
	Path            string    `json:"path"`
	Line            int       `json:"line"`
	Outdated        bool      `json:"outdated"`
	URL             string    `json:"url"`
	Comments        []Comment `json:"comments"`
	CommentsOmitted int       `json:"comments_omitted"`
}

type Comment struct {
	Author    string `json:"author"`
	Body      string `json:"body"`
	Truncated bool   `json:"truncated"`
}

type rawThreads struct {
	Errors []json.RawMessage `json:"errors"`
	Data   *struct {
		Repository *struct {
			PullRequest *struct {
				ReviewThreads struct {
					Nodes []struct {
						IsResolved   bool   `json:"isResolved"`
						IsOutdated   bool   `json:"isOutdated"`
						Path         string `json:"path"`
						Line         int    `json:"line"`
						OriginalLine int    `json:"originalLine"`
						Comments     struct {
							TotalCount int `json:"totalCount"`
							Nodes      []struct {
								IsMinimized bool `json:"isMinimized"`
								Author      *struct {
									Login string `json:"login"`
								} `json:"author"`
								Body string `json:"body"`
								URL  string `json:"url"`
							} `json:"nodes"`
						} `json:"comments"`
					} `json:"nodes"`
				} `json:"reviewThreads"`
			} `json:"pullRequest"`
		} `json:"repository"`
	} `json:"data"`
}

// threads lists the unresolved review threads of a pull request (of the newest 100 it has), current ones before outdated ones;
// omitted is how many past maxThreads were left out. Every string is external text and is cleaned here.
func (g ghRunner) threads(ctx context.Context, owner, repo string, number int) ([]Thread, int, error) {
	out, err := g.run(ctx, "gh.threads", []string{"api", "graphql", "-f", "query=" + threadsQuery, "-f", "owner=" + owner, "-f", "name=" + repo, "-F", "number=" + strconv.Itoa(number)})
	if err != nil {
		return nil, 0, err
	}
	var raw rawThreads
	if json.Unmarshal(out, &raw) != nil || len(raw.Errors) > 0 || raw.Data == nil || raw.Data.Repository == nil || raw.Data.Repository.PullRequest == nil {
		log.Printf("[gh] threads: %v (exit 0)", errProviderFailed)
		return nil, 0, errProviderFailed
	}
	all := []Thread{}
	for _, n := range raw.Data.Repository.PullRequest.ReviewThreads.Nodes {
		if n.IsResolved {
			continue
		}
		t := Thread{Line: n.Line, Outdated: n.IsOutdated, Comments: []Comment{}}
		if n.IsOutdated || t.Line == 0 {
			t.Line = n.OriginalLine
		}
		t.Path, _ = clean(n.Path, maxPath, 1)
		for i, c := range n.Comments.Nodes {
			if i == 0 {
				t.URL = cleanURL(c.URL)
			}
			if c.IsMinimized { // hidden on the page (spam, abuse, off-topic): not something a reviewer is asking for
				continue
			}
			if len(t.Comments) == maxThreadComment {
				break
			}
			author := ""
			if c.Author != nil {
				author = c.Author.Login
			}
			t.Comments = append(t.Comments, cleanComment(author, c.Body))
		}
		if len(t.Comments) == 0 && n.Comments.TotalCount <= len(n.Comments.Nodes) { // every comment it has is hidden
			continue
		}
		t.CommentsOmitted = max(0, n.Comments.TotalCount-len(t.Comments))
		all = append(all, t)
	}
	sort.SliceStable(all, func(i, j int) bool { return !all[i].Outdated && all[j].Outdated })
	shown, omitted := capThreads(all)
	return shown, omitted, nil
}

func cleanComment(author, body string) (c Comment) {
	c.Author, _ = clean(author, maxAuthor, 1)
	c.Body, c.Truncated = clean(body, maxBody, maxBodyLines)
	return c
}

// capThreads keeps the first maxThreads and says how many were left out; the list is never nil.
func capThreads(all []Thread) ([]Thread, int) {
	if all == nil {
		return []Thread{}, 0
	}
	n := min(len(all), maxThreads)
	return all[:n], len(all) - n
}
