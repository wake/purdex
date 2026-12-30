Synthetic Codex rollout: edits of one file and of several, declined and failed ones, and one over the line cap.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- `item-one` changes one file in two hunks: it has `diff`. `item-many` has `diffs`, sorted by path: an added file, an updated one, a deleted one and a renamed one, shown by its new path (`source.go`); the old path is in `input`.
- `item-declined` and `item-failed` carry the message of Codex as their output; the diff is what would have changed.
- `item-large` adds 450 lines and 1 line: `diffs` holds 400 lines in all, the small file is whole and the large one is `truncated`, with `added` still 450.
- Closed session (`live: false`).
