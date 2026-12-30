Synthetic Codex rollout: MCP and dynamic tools, web searches, a viewed image and a generated one.

- Hand-written rows (no recording), in the shapes of Codex 0.180.0.
- An MCP step has the tool name `mcp__server__tickets`. A failed one shows its error as the output; `item-mcp-open` was recorded while in progress, so it stays `running` with no output, though its turn is done.
- Images in an output leave `[image]` in the text and their type and size, never the data.
- `item-search`, `item-open` and `item-find` are searches of the web, summed up by the query, the address and the pattern. The results are not shown.
- `item-draw` keeps the prompt only, not where the image was saved.
- Closed session (`live: false`).
