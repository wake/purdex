Synthetic Codex rollout: commands that succeed, fail, are declined, print a long log and print nothing.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- `["/bin/zsh","-lc",x]` and `["/bin/bash","-lc",x]` show `x`; `item-long` has another shape, so its words are joined by spaces.
- `item-declined` has no exit code and no `duration`: its `duration_ms` comes from the start and end times.
- `item-long` prints 1200 lines, 24000 bytes: the end is kept.
- `item-quiet` has an output with no lines, and exit code 0 is still there.
- Closed session (`live: false`).
