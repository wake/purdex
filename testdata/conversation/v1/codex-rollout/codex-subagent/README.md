Synthetic Codex rollout: a subagent's own file, with a copy of its parent's rows, that runs subagents itself.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- The rows with the ordinals 1 to 6 are copies of the parent's history: its turn, messages and usage do not appear.
- `started` and `interacted` are a step each. `completed` and `interrupted` add none: in turn 2 they change the `state` of the steps in turn 1 to `done` (parser) and `interrupted` (reader). The `status` of such a step is `done`: the action itself is over.
- `item-parser-more` comes after the end of that agent and does not set it back to `running`.
- `item-late` ends an agent with no earlier step, so it is a step of its own.
- `item-ask` names one receiver and so has a `subagent`, without a state; the `wait` calls name none. `item-wait-cut` was interrupted: `denied`, with `denial: interrupted`.
- Closed session (`live: false`).
