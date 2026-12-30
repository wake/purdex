Synthetic Codex rollout: the ways a turn ends: interrupted, failed, out of budget, and with no end row.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- Turn 1 is aborted with the reason `interrupted`. Turns 2 and 3 complete with an error: `kind` is the name of the error, also when the error carries data (turn 3).
- Turn 4 is aborted with the reason `budget_limited`: it is `failed`, and has no `error` because the row has none.
- Turn 5 has no end row and another turn follows: `interrupted`, ended at its own last row, not when turn 6 starts.
- Turn 7 has no end row and is the last. The session is closed (`live: false`), so it is `interrupted` too; in a live session it would be `running`.
