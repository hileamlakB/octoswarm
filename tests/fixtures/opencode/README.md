# OpenCode JSONL fixture provenance

Researched 2026-10-18. Release **v1.19.3**, commit
`e3c4eb242585dcd77be1a867391b7c25fd47ce52` (released 2026-10-16).

- [CLI documentation](https://opencode.ai/docs/cli/): `run --format json`, stdin input, model, variant, agent, auto mode and `OPENCODE_CONFIG_CONTENT`.
- [Permissions documentation](https://opencode.ai/docs/permissions/): permission actions, precedence, external-directory rules and task restrictions.
- [JSON emitter](https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/opencode/src/cli/cmd/run.ts): completed text/tools, step records, errors, root-session filtering. No overall-success JSON record is emitted; `step_finish.reason = stop` and exit 0 are required. `tool-calls` and `unknown` can be followed by another step.
- [Upstream CLI integration tests](https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/opencode/test/cli/run/run-process.test.ts): the test “--format json preserves reasoning, tool, and continuation ordering” supplies `upstream-ordering.jsonl`'s event sequence and text/tool payloads. This fixture is a **reconstruction of that upstream example**, not a local CLI recording. IDs, timestamps and usage numbers are synthetic.
- [Part schema](https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/schema/src/v1/session.ts): `callID`, tool state, error and step token fields.
- [Usage normalization](https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/opencode/src/session/session.ts): `getUsage` separates cache read/write from input and reasoning from output. Octoswarm restores inclusive input/output counts, reports cache reads separately, and passes through the CLI's cost without calculating prices. Each unique step is counted once.
- [Native task tool](https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/opencode/src/tool/task.ts): `metadata.sessionId`, `parentSessionId`, `background`, `input.subagent_type`. Child session tools/usage are not forwarded by `run`.

`synthetic-subagents.jsonl` and `synthetic-fatal.jsonl` are explicitly synthetic edge cases conforming to these schemas. Inline tests likewise use synthetic malformed, repeated, truncated, and long-text records. No fixtures require an installation, credentials or network.

The parser also handles the equivalent renderer in upstream dev commit
`63c1a27af5a391d9caa55b82694f496911e1859b`,
[noninteractive.ts](https://github.com/anomalyco/opencode/blob/63c1a27af5a391d9caa55b82694f496911e1859b/packages/cli/src/run/noninteractive.ts): tool call `id` with `partID`, nested `state.metadata.metadata`, and `error.message`. This compatibility path is tested with synthetic records.

Tool/subagent starts appear retrospectively because JSON emits tool records only at completion. Background tasks yield a start/progress indication, never an invented completion. Model/version, child usage, child nested events and live task progress are absent. Read-only runs use a dedicated primary agent with deny-all plus read/glob/grep/webfetch/websearch/lsp; shell, edits and task delegation are denied. Worker runs use auto mode, which still respects explicit denies; disabling native agents sets task to deny. These are harness permissions, not an OS sandbox. Custom plugins or an attached server can alter enforcement; the adapter's policy applies to its local process.

OpenCode has no `--add-dir`/write-sandbox flag. Worker auto mode can approve external-directory requests (including Octoswarm's git common directory), subject to configured explicit denies; `writableDirs` is not a filesystem allowlist for this backend. Existing inline configuration and unrelated environment variables are preserved. The adapter selects its dedicated primary agent after extra arguments so that an accidental `--agent` override cannot silently remove its tool policy. Other advanced extras such as remote `--attach` may use a server whose configuration is outside this local policy.
