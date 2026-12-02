# Cursor CLI backend

Octoswarm runs Cursor's headless agent (`cursor-agent`, also installed as `agent`) as a
planner, worker or probe, like Claude Code and Codex. The adapter was built against CLI
`2026.10.16` from captured streams (see `tests/fixtures/cursor/`).

## Setup

1. Install the CLI: `curl https://cursor.com/install -fsS | bash` (puts `agent` and
   `cursor-agent` in `~/.local/bin`). Octoswarm runs `agent`; point it elsewhere with
   `--cursor-bin`, `OCTOSWARM_CURSOR_BIN` or `backends.cursor.command`.
2. Authenticate once, either way:
   - `agent login` on the machine (browser sign-in; `NO_OPEN_BROWSER=1` prints a link), or
   - `CURSOR_API_KEY=...` in the env file passed with `--env-file` (or in the environment).
     `CURSOR_KEY` is accepted as an alias, like `OPENAI_KEY` and `ANTHROPIC_KEY`.
3. Check it: `octoswarm doctor` prints a `cursor` block with
   - `auth`: `logged in` / `not logged in` and `CURSOR_API_KEY SET` / `UNSET` (never the
     value or the account),
   - `account models`: every id `agent models` lists for the account,
   - a probe per default model and a sandbox check (one `echo` through Cursor's shell tool,
     run with worker permissions).

## Choosing Cursor models

Cursor model ids come from `agent models` (for example `composer-2.5`, `gpt-5.5-medium`,
`claude-opus-5-5-high`, `auto`). Effort and speed are part of the id (`-low`, `-high`,
`-xhigh`, `-fast`). The catalog probes `composer-2.5` and `claude-opus-5-5-high` by default;
an id the account does not list is marked unavailable without a model call.

Any other id becomes available to the planner when:

- the goal names it: `Use one cursor:gpt-5.5-medium worker for the parser`,
- a role or the worker pool names it: `--worker cursor:composer-2.5`,
  `--workers cursor:composer-2.5,claude-code:claude-sonnet-5-5`, or
- `catalog.models` lists it: `{ "catalog": { "models": { "cursor": ["gpt-5.5-medium"] } } }`.

## How agents run

| | Command |
| --- | --- |
| Worker | `agent -p --output-format stream-json --stream-partial-output --trust --model <id> --force` |
| Worker, `sandbox: "enabled"` | `... --sandbox enabled --add-dir <git common dir>` (no `--force`) |
| Worker, `sandbox: "bypass"` | `... --force --sandbox disabled` |
| Planner / probe | `... --mode ask` (read-only, no shell) |
| Coordinated planner | no `--mode`; a private `.cursor/cli.json` allows `Read(**)` and the six coordination tools, denies `Write(**)` and `Shell(*)` |
| Continuation | `... --resume <session id>` |

The brief goes on stdin. `--trust` is always passed because every Octoswarm worktree is a
new workspace, and print mode without it refuses to run in an untrusted directory.

### Sandbox setting

```json
{ "backends": { "cursor": { "sandbox": "enabled" } } }
```

- unset (default): workers use `--force` ("Run Everything"). Commands run unsandboxed;
  explicit denies in Cursor's permissions still apply. This matches how Claude Code workers run.
- `"enabled"`: shell commands run in Cursor's sandbox. Writes are limited to the worktree and
  the git directory (added with `--add-dir` so commits work), and network access follows
  Cursor's sandbox policy. Commands that need more are rejected, because print mode cannot
  ask; the agent sees `rejected by Cursor's permissions` and works around it. Verified with
  CLI 2026.10.16: file edits apply and `git commit` works in a worktree (older docs say print
  mode without `--force` only proposes changes).
- `"bypass"`: `--force --sandbox disabled`, overriding a sandbox turned on in Cursor's own config.

## Coordination tools (MCP)

Each Cursor agent gets Octoswarm's coordination server through the project's
`.cursor/mcp.json`, the only place Cursor's CLI reads project MCP servers from. Octoswarm
merges its server into the existing file, links the merged copy into the worktree for the
agent's lifetime, passes `--approve-mcps`, and restores the original file afterwards (a
recovery record survives a killed run, and a git hook keeps the overlay out of commits).
Sandboxed workers also get a private `.cursor/cli.json` that adds the six coordination tools
to the project's allow list.

`--approve-mcps` approves the project's servers. Your global servers are not loaded: Cursor's
CLI reads `~/.cursor/mcp.json` from `HOME` and has no flag to skip it, so each agent runs with
`HOME` pointing at a private overlay under the run's config directory. The overlay links every
entry of your real home (so keychain login, `CURSOR_API_KEY`, `~/.gitconfig` and `~/.ssh` work as
before) except:

- `~/.cursor/mcp.json`, replaced by a file holding only the servers in `backends.cursor.mcpAllow`;
- `~/.cursor/plugins` and `~/.claude/plugins`, replaced by empty read-only directories, because
  Cursor otherwise loads account plugins and Claude Code plugins, with their MCP servers.

Your real files are never modified, and the overlay is deleted when the agent exits. To let a
global server through, list it: `{ "backends": { "cursor": { "mcpAllow": ["context7"] } } }`.
`"mcp": "inherit"` runs agents with your real `HOME`, loading everything as in any Cursor session.
`octoswarm doctor` prints the servers Cursor agents see and the ones hidden.

## Stream, subagents and resume

The adapter reads `system/init` (session id, model display name), assistant messages
(including the message before each tool call), `thinking`, tool calls with their files
(`read`, `edit`, `shell`, `grep`, `glob`, MCP tools as `server.tool`) and the terminal
`result`. Shell results carry their output and exit code; rejected calls are failures.

Cursor's Task tool shows up as a subagent in the tracker: its description, type
(`cursor-explore`, ...) and prompt when it starts, and its conversation when it finishes
(Cursor does not stream a subagent's steps live). Cursor has no switch to turn Task off for
one run, so `--subagents off` is asked for in the brief rather than enforced.

An interrupted worker is continued with `--resume <session id>` on the next attempt, as with
`claude --resume` and `codex exec resume`.

## Cost

The terminal `result` reports `inputTokens`, `outputTokens`, `cacheReadTokens` and
`cacheWriteTokens` for that process's own model calls, but no dollars. Octoswarm counts input as
all three input figures, prices cache reads at the cached rate and cache writes at the
cache-write rate (Claude's are 1.25x input), and takes the prices from `pricing`:

- built in: `composer-2.5`, `cursor-grok-4.6`, `grok-4.7` and their `-fast` tiers, and the base
  Claude/GPT models; a variant id (`claude-opus-5-5-high-fast`) uses its base model's price, or
  the base's `-fast` entry when there is one (`cursor-grok-4.6-high-fast` -> `cursor-grok-4.6-fast`);
- add others under `pricing` in the config, keyed by the Cursor id or its base id.

On Teams and Enterprise plans Cursor adds its Token Rate, $0.25 per million tokens (input,
cached and output), to third-party models such as Claude, GPT and Gemini; set
`backends.cursor.tokenRatePerMTok: 0.25` to count it. Composer and Grok are exempt, and are
billed at these rates only beyond a seat's weekly included usage.

What the cost leaves out:

- **Task subagents.** Cursor reports no usage for them, and the parent's usage does not include
  their model calls, so a Cursor agent that delegates spends more than it shows. The tracker
  marks such subagents "not reported by Cursor".
- **A process that ends without its `result`** (killed, crashed, interrupted): Cursor reports
  nothing, so the last live estimate stands in for it.

Priced Cursor cost is marked "estimated" in the tracker (Octoswarm's prices, not Cursor's
bill). A model with no price (for example `auto`) shows "n/a", never $0. While an agent works, a
live estimate from the streamed text is shown and replaced by the reported tokens when it
finishes. A resumed session reports only the new process's calls, so nothing is counted twice.

## Running Cursor on a server (e.g. EC2)

Octoswarm does not install or configure anything on a server. To enable Cursor there:

1. Install the CLI as the user that runs Octoswarm: `curl https://cursor.com/install -fsS | bash`,
   and make sure `~/.local/bin` is on that user's `PATH` (or set `OCTOSWARM_CURSOR_BIN`).
2. Create a user API key (Cursor Dashboard → API Keys) and put it in the env
   file you pass with `--env-file`: `CURSOR_API_KEY=...`. Browser login is not practical on a
   headless host. Keep the file readable by that user only (`chmod 600`).
3. Choose the sandbox setting in the run's config. Cursor's sandbox depends on what the OS
   allows; if `octoswarm doctor` reports the sandbox check failed with
   `"sandbox": "enabled"`, remove the setting (workers then run with
   `--force`) and isolate the host instead, for example by running as an unprivileged user
   or in a container.
4. Run `octoswarm doctor --env-file <file>`: expect `auth  login unknown; CURSOR_API_KEY SET`
   or `logged in`, the account model list, and `sandbox  ok`.
5. Check the `mcp servers` line of `octoswarm doctor`: agents see only the coordination server,
   the repository's `.cursor/mcp.json` and anything in `backends.cursor.mcpAllow`.
