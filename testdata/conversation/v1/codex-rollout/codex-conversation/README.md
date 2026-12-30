Synthetic Codex rollout: two turns of messages, progress, thinking, usage, settings and rate limits.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- Turn 1: a `commentary` message is `progress`; one thinking item has only its duration, the other has text; the answer's two parts are joined.
- Turn 1 repeats its last `token_count`: `output_tokens` is 350, the difference of the running totals, not the sum of the rows.
- Turn 2: a new `turn_context` replaces the model, effort and settings; a `token_count` without values keeps the last ones; the second rate limit is the 5 hour one.
- The `response_item` row is a note Codex injects; it is not read, so it is not a prompt.
- Closed session (`live: false`).
