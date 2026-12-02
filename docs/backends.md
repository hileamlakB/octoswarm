# Backends

Octoswarm runs each agent in its native CLI, non-interactively, and reads the CLI's JSON stream.
Every backend works for every role: planner, default worker or any configured profile.

| Backend | ID | Command Octoswarm runs | Read-only roles (planner, probes) | Native subagents in the tracker | Usage reported |
| --- | --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs) | `claude-code` | `claude -p --output-format stream-json --verbose --include-partial-messages` | Write tools disallowed | `Agent` tool spans and nested task events, any depth | Tokens and cost |
| [Codex](https://developers.openai.com/codex) | `codex` | `codex exec --json -` | Read-only sandbox | Collaboration tool items | Tokens (priced from `pricing`) |
| [Cursor CLI](https://cursor.com/docs/cli/overview) | `cursor` | `agent -p --output-format stream-json --stream-partial-output --trust` (brief on stdin) | `--mode ask` | Task tool spans; the child conversation arrives at completion | Tokens (priced from `pricing`) |
| [Gemini CLI](https://geminicli.com/docs/) | `gemini-cli` | `gemini --output-format stream-json --prompt …` | Plan mode plus a temporary read-tool policy | `invoke_agent` tool spans | Tokens by model |
| [OpenCode](https://opencode.ai/docs/cli/) | `opencode` | `opencode run --format json` | A dedicated agent with a read-tool allowlist | Task metadata with child session IDs | Tokens and cost |

Workers run with edits and shell commands auto-approved, because nobody is there to click
"allow". What that means per backend, and how to contain it, is in [security](security.md).

## Choosing models

The shorthand is `backend:model`. Use model IDs your installed CLI and account support; OpenCode
model IDs include their provider.

```sh
octoswarm run "Review and implement the migration" \
  --planner "gemini-cli:<gemini-model>" \
  --worker "cursor:<cursor-model>"

octoswarm run "Implement the API" \
  --planner "claude-code:claude-opus-5-5" \
  --workers "codex:gpt-5.5,opencode:<provider>/<model>"
```

Or say it in the goal ("plan with Codex, write the code with Claude"), or pin it in the config
file. Named profiles let the planner route kinds of work to different models:

```json
{
  "roles": {
    "planner": { "backend": "gemini-cli", "model": "<gemini-model>" },
    "worker": { "backend": "opencode", "model": "<provider>/<model>" },
    "reviewer": { "backend": "cursor", "model": "<cursor-model>", "description": "Review implementation and tests" }
  },
  "backends": {
    "cursor": { "command": "/opt/tools/agent", "sandbox": "enabled" },
    "gemini-cli": { "command": "/opt/tools/gemini" }
  }
}
```

Backend `extraArgs` precede role `extraArgs`. These are native CLI arguments: flags that change
the output format, attach to remote servers or change permissions can break the adapter's
assumptions. Keep the documented JSON output enabled. OpenCode maps a profile's `effort` to
`--variant` and Claude Code to `--effort`. Cursor encodes effort in its model ids (`gpt-5.5-high`, `claude-opus-5-5-xhigh`);
Gemini does not map the generic effort setting.

## Executable overrides

Precedence is CLI flag, then environment variable, then `backends.<id>.command`, then an
Octoswarm tools install, then the default executable on `PATH`. The tools install is
`~/.octoswarm/tools` (or `$OCTOSWARM_HOME/tools`): Octoswarm uses `node_modules/.bin/<default>`
or `bin/<default>` there when it exists, so a newer CLI can live beside an older global one that
Octoswarm never upgrades or changes. A leading `~` expands to `HOME`. Overrides apply to runs,
resumes, doctor and probes.

`doctor` prints each backend's binary, where it came from and its version, and names a different
global binary it shadows. When a configured model needs a newer CLI than the one found (Claude
Code needs 2.1.280 or newer for `claude-opus-5-5`), `doctor` warns and says where to install one.

| Backend | Flag | Environment variable | Default |
| --- | --- | --- | --- |
| `claude-code` | `--claude-bin` | `OCTOSWARM_CLAUDE_BIN` | `claude` |
| `codex` | `--codex-bin` | `OCTOSWARM_CODEX_BIN` | `codex` |
| `cursor` | `--cursor-bin` | `OCTOSWARM_CURSOR_BIN` | `agent` |
| `gemini-cli` | `--gemini-bin` | `OCTOSWARM_GEMINI_BIN` | `gemini` |
| `opencode` | `--opencode-bin` | `OCTOSWARM_OPENCODE_BIN` | `opencode` |

## Discovery, probes and the sandbox check

`doctor` (and `run`, before planning) builds the capability catalog the planner sees: each backend
in `catalog.discover` with its version or "not installed", and a probe result for each model it
knows about. Cursor probes `composer-2.5` and `claude-opus-5-5-high` by default and lists every
model id `agent models` reports for the account. Gemini CLI and OpenCode have no built-in model
list. Any other model becomes available to the planner when a role or `catalog.models` names it,
or when the goal names it as `backend:model` ("use one `cursor:gpt-5.5-medium` worker"). Missing or broken backends
you did not select do not stop a run. `doctor --no-probe` only lists versions; `run
--no-preflight` skips the model requests. Successful probes are cached for
`catalog.probeCacheHours` (12 by default).

The sandbox check runs `echo octoswarm-sandbox-ok` through one working model per backend, invoked
as Octoswarm invokes that backend (Codex and Claude Code read-only, as planners run; Cursor,
Gemini CLI and OpenCode with worker permissions, since their planners have no shell). A sandbox
that cannot start marks the backend's models unavailable and prints the remedy. During a run, an
agent whose first shell commands fail with a sandbox-start error (`bwrap: ...`,
`Failed RTM_NEWADDR`) or are all denied is stopped, and the run fails fast instead of working
blind.

Authentication uses each CLI's normal login or environment. `doctor` prints key names only.

## Git identity

Runs and agents commit. If git has no usable identity in the repository (no `user.name` /
`user.email`, and a host name git cannot guess an address from), a run sets a repo-local
`Octoswarm <octoswarm@localhost>` and logs it. `doctor` prints the identity commits will use.
`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` are
respected.

## Capability limits

The adapters do not add an OS sandbox beyond what their CLIs provide. Native permission settings
and installed plugins still apply.

- **Claude Code:** agents run with `--permission-mode bypassPermissions`; read-only roles have
  write tools disallowed. `settingSources` limits which settings files (and their hooks and
  plugins) apply. Interrupted sessions continue with `--resume`.
- **Claude Code background tasks:** in `-p` mode the Agent tool can start subagents in the
  background. When the parent ends its turn, `claude -p` waits for them only up to an internal
  ceiling (10 minutes by default) and then stops them; no CLI flag makes it wait. Octoswarm
  therefore sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, so subagents and shell commands run in
  the foreground and the parent gets their results before it can finish.
  `backends.claude-code.backgroundTasks` changes this: `"foreground"` (default), `"wait"` (keeps
  background tasks and sets `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`, so `-p` waits without a
  ceiling; a background shell that never exits then keeps the agent running) or `"native"`.
- **Codex subagents:** `spawn_agent` subagents run until the parent calls `wait` or its turn ends;
  `codex exec` has no setting to wait for them. A subagent cut off this way (reported as
  `shutdown` or `closed`) is handled by resuming the parent's session with `codex exec resume`
  (see [cut-off subagents](architecture.md#long-running-runs-and-resume)).
- **Codex:** agents run in Codex's bubblewrap sandbox: `read-only` for planners and probes,
  `workspace-write` with network for workers. Where bubblewrap cannot start, for example on Ubuntu
  24.04 with `kernel.apparmor_restrict_unprivileged_userns=1` (`bwrap: loopback: Failed
  RTM_NEWADDR` or `setting up uid map: Permission denied`) or inside Docker, set
  `{ "backends": { "codex": { "sandbox": "bypass" } } }` (or `OCTOSWARM_CODEX_SANDBOX=bypass`) to
  run Codex with `--dangerously-bypass-approvals-and-sandbox`. Planners are then read-only by
  instruction only, so run Octoswarm in a container or as an unprivileged user. Interrupted
  sessions continue with `codex exec resume`.
- **Cursor:** workers use `--force` (Cursor's "Run Everything": no sandbox, explicit denies still
  apply). `{ "backends": { "cursor": { "sandbox": "enabled" } } }` runs their shell commands in
  Cursor's sandbox instead, with the git directory added as a workspace root so commits work;
  commands that need more are rejected, since print mode cannot ask. `"bypass"` also passes
  `--sandbox disabled`. Planners and probes use Ask mode; coordinated planners get a private
  deny-write/shell permission file instead, because Ask mode hides MCP tools. Cursor has no
  per-run switch to disable its Task subagents, so `subagents: "off"` is asked for in the brief,
  not enforced. Cost is priced from reported tokens. Global MCP servers and plugins are hidden
  through a `HOME` overlay (see below). Interrupted sessions continue with `agent --resume`. The
  [Cursor guide](cursor.md) has the details.
- **Gemini CLI:** workers use YOLO approval mode. Disabling worker subagents adds a temporary
  policy denying `invoke_agent`. Read-only runs deny every tool except known read, search and web
  tools; plan mode alone can switch to YOLO in headless execution, so Octoswarm adds that policy.
  Policies are removed after the run, and administrator policies may override them. Additional
  directories use `--include-directories`. Requires a CLI with `--policy` and
  `--approval-mode plan`. Subagent spans have no child session IDs, nesting, inner progress or
  child usage.
- **OpenCode:** workers use `--auto`, with explicit task denies when subagents are disabled.
  Planner and probe agents allow read, glob, grep, webfetch, websearch and lsp only, and always
  deny delegation. Per-run agents are supplied through `OPENCODE_CONFIG_CONTENT`, preserving
  unrelated inline settings. These are harness policies, not OS sandboxes. Tool records arrive at
  completion, so tool and subagent starts are observed after the fact. Success requires a terminal
  `stop` and exit code zero.

## Session forks

Octoswarm forks sessions where the fork reads the parent's prompt cache. Claude Code workers fork
a warm base session (`--resume <id> --fork-session`), and Claude Code retries and `spawn` with
`fork: true` fork too. Codex retries resume in place (`codex exec resume`), because a persisted
`codex exec fork` starts a new cache key. Cursor resumes only in the same directory. OpenCode and
Gemini CLI start fresh. See [forked starts](forking.md).

## Coordination support

Agents get the run's [coordination tools](coordination.md) (message box and leases) through
per-run MCP configuration for each backend whose CLI supports MCP servers. Your global CLI
configuration is never modified. Backends without MCP support run without the tools.

## MCP servers agents see

By default (`backends.<id>.mcp: "isolated"`) an agent sees the coordination server, the servers
configured in the repository, and global servers named in `backends.<id>.mcpAllow`. Everything
else your CLI would load (user config, plugins, extensions, account connectors) is hidden, using
each CLI's own mechanism:

| Backend | Repository servers | How global servers are hidden |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `--strict-mcp-config` with `--mcp-config` files; hides `~/.claude.json` servers, plugin servers and claude.ai connectors |
| Codex | `.codex/config.toml` | `-c mcp_servers.<name>.enabled=false` for each global server, plus `--disable apps --disable plugins` |
| Cursor | `.cursor/mcp.json` | A per-agent `HOME` overlay without `~/.cursor/mcp.json` and the plugin caches ([details](cursor.md#coordination-tools-mcp)) |
| Gemini CLI | `.gemini/settings.json` | `--allowed-mcp-server-names`; also filters extension servers |
| OpenCode | `opencode.json`, `.opencode/opencode.json` | `OPENCODE_CONFIG_CONTENT` entries with `enabled: false` |

```json
{ "backends": { "claude-code": { "mcpAllow": ["context7"] }, "codex": { "mcp": "inherit" } } }
```

`"inherit"` keeps the CLI's normal behaviour. `octoswarm doctor` prints an `mcp servers` line per
backend with what agents see and what is hidden. Authentication is untouched in both modes.

`scripts/mcp-check.ts` runs a real check: it starts a coordination service, asks one agent per
target to list its MCP tools and reports anything besides the coordination tools
(`pnpm tsx scripts/mcp-check.ts claude-code:claude-haiku-4-5 cursor:composer-2.5`, with
`--modes isolated,inherit` to compare). It uses each CLI's login and prints no keys.

## Stream references

Parsers are tested offline against recorded streams. Fixture provenance pins upstream versions:
[Cursor](../tests/fixtures/cursor/README.md), [Gemini CLI](../tests/fixtures/gemini-cli/README.md),
[OpenCode](../tests/fixtures/opencode/README.md). Official references:
[Claude Code headless](https://code.claude.com/docs/en/headless),
[Codex non-interactive](https://developers.openai.com/codex/noninteractive),
[Cursor output format](https://cursor.com/docs/cli/reference/output-format),
[Gemini headless mode](https://geminicli.com/docs/cli/headless/),
[OpenCode CLI](https://opencode.ai/docs/cli/).

## Adding a backend

Implement a stream parser and a command builder, register the adapter in
`src/agents/registry.ts`, and add offline fixture tests. Keep backend policy inside its adapter.
See [architecture](architecture.md#adapters).
