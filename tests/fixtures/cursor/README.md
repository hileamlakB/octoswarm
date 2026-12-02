# Cursor fixture provenance

The `captured-*.jsonl` files are real `agent -p --output-format stream-json` runs from
Cursor CLI `2026.10.16` on macOS, captured 2026-10-18, so the parser is tested against what the
CLI actually emits:

- `captured-worker.jsonl`: a `--force` worker that reads, writes, edits and runs a shell command.
- `captured-resume.jsonl`: the same chat continued with `--resume <session id>`.
- `captured-mcp.jsonl`: a project `.cursor/mcp.json` server loaded with `--approve-mcps`
  (`getMcpToolsToolCall`, `mcpToolCall`).
- `captured-subagent.jsonl`: a Task (`taskToolCall`) explore subagent.
- `captured-sandbox.jsonl`: `--sandbox enabled` without `--force`, with a failing and a
  rejected shell command.
- `captured-partial.jsonl`: `--stream-partial-output` (CLI `2026.10.16`, captured 2026-10-18): thinking
  deltas, 297 text deltas with `timestamp_ms` and no `model_call_id`, then one flush of the whole
  text without `timestamp_ms`. The request id is removed.
- `captured-octoswarm-worker.jsonl`: the `composer-2.5` worker of a real mixed-backend
  Octoswarm run (Codex planner, Cursor and Claude Code workers); the brief is replaced by a stub.

Scrubbing: working directories are replaced with `/repo`, the home directory with
`/home/user`, long tool output and file contents are truncated, and runs of thinking deltas
are collapsed. They contain no keys, emails or account data. They show what the documented
example below lacks: assistant segments before a tool call carry `model_call_id` and
`timestamp_ms` without partial output, and the terminal `result` has `usage`
(`inputTokens` excludes `cacheReadTokens`/`cacheWriteTokens`).

`documented.jsonl` is an adapted, shortened example from the official
[output format reference](https://cursor.com/docs/cli/reference/output-format),
accessed 2026-10-17. IDs are replaced and the write step omitted. This is a
documented example, not a captured CLI run. Cursor publishes no stream schema
version or CLI build number on that page. `../cursor-synthetic.jsonl` and the
inline edge cases in `../../cursor.test.ts` are synthetic.

The reference specifies system/init, user/assistant, correlated tool_call
started/completed, and a successful terminal result. Fatal failures may end the
stream early and appear only on stderr. It does not specify usage, prices, or
subagent parent/session fields, so none are inferred. Partial-output tests follow
the documented timestamp_ms/model_call_id duplicate-flush rules. Structured
error records in tests are defensive synthetic cases, not documented examples.

Commands follow the [parameters reference](https://cursor.com/docs/cli/reference/parameters)
and [read-only Ask mode](https://cursor.com/docs/cli/overview).
