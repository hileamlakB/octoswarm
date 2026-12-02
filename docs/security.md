# Security model

Octoswarm runs autonomous coding agents for hours without anyone approving each action. This page
explains what that means, what Octoswarm protects, what it delegates, and how to contain a run. To
report a vulnerability, see [SECURITY.md](../SECURITY.md).

- [Agent permissions](#agent-permissions)
- [The Codex sandbox bypass](#the-codex-sandbox-bypass)
- [Containing a run](#containing-a-run)
- [Keys](#keys)
- [The tracker and dashboard](#the-tracker-and-dashboard)
- [The coordination server](#the-coordination-server)
- [Data Octoswarm keeps](#data-octoswarm-keeps)

## Agent permissions

Nobody is there to click "allow", so workers run with edits and shell commands auto-approved.
Octoswarm does not add an OS sandbox; isolation comes from each CLI's own sandbox (where it has one)
and from where you run Octoswarm.

| Backend | Workers | Planners and probes |
| --- | --- | --- |
| Claude Code | `--permission-mode bypassPermissions` | Write tools disallowed |
| Codex | `workspace-write` sandbox with network | `read-only` sandbox |
| Codex with `sandbox: "bypass"` | `--dangerously-bypass-approvals-and-sandbox` | Same flag; read-only by instruction only |
| Cursor CLI | `--force`, no sandbox (explicit denies still apply); with `sandbox: "enabled"`, Cursor's sandbox | Ask mode, or a deny-write/shell permission file for coordinated planners |
| Gemini CLI | YOLO approval mode | Plan mode plus a temporary read-tool policy |
| OpenCode | `--auto` | A dedicated agent allowing read, search and web tools only |

What this means in practice:

- A worker can run any command its CLI allows, with your user's permissions, in its worktree and
  often beyond it. Codex's sandbox confines writes to the worktree; the others rely on their own
  permission settings.
- Agents have network access. They can install packages, call APIs and read the web.
- Agents see the repository, including files git ignores, such as `.env`.
- Agents do not see your global MCP servers. By default each agent gets only the run's coordination
  server and the servers configured in the repository (`.mcp.json`, `.codex/config.toml`,
  `.cursor/mcp.json`, `.gemini/settings.json`, `opencode.json`). Servers from your user config,
  plugins, extensions and account connectors (a brokerage or database server you use
  interactively, for example) are hidden. `backends.<id>.mcpAllow` lets named servers through;
  `backends.<id>.mcp: "inherit"` restores the CLI's normal behaviour. `octoswarm doctor` lists what
  each backend's agents see. See [MCP servers agents see](backends.md#mcp-servers-agents-see).
- Other installed plugins and hooks still apply. For Claude Code,
  `backends.claude-code.settingSources` (for example `"project,local"`) leaves user-level hooks and
  plugins out.

Worktrees isolate tasks from each other and from your branch, not from your machine. The merge
gates (`has-commits`, and any `command` gate you add) check results before they land; they are not
a security boundary.

## The Codex sandbox bypass

Codex sandboxes commands with bubblewrap, which needs unprivileged user namespaces. Where those are
unavailable (Ubuntu 24.04's AppArmor restriction, most Docker containers, some CI runners), every
Codex command fails. Octoswarm detects this in `doctor`, in the run preflight and in the first
commands of a run, and stops instead of letting agents work blind.

You then have two options:

1. **Allow user namespaces on the host** (`sysctl kernel.apparmor_restrict_unprivileged_userns=0`
   on Ubuntu), keeping Codex's sandbox.
2. **Bypass it:** `{ "backends": { "codex": { "sandbox": "bypass" } } }` or
   `OCTOSWARM_CODEX_SANDBOX=bypass`. Every Codex agent, planners included, then runs with
   `--dangerously-bypass-approvals-and-sandbox`. Planners stay read-only only because they are told
   to. Use this inside a container or as a dedicated unprivileged user, never on a machine whose
   files you cannot afford to lose.

The `full` Docker image sets the bypass, because the container is the sandbox.

## Containing a run

From lightest to strongest:

- **A dedicated user account** that owns only the repositories it works on and has no access to
  your SSH keys, cloud credentials or browser profiles.
- **The `full` Docker image**, with only the repository mounted. The agents can change what you
  mount and reach the network; nothing else on the host. Add `--network` restrictions or an egress
  proxy if you need to limit network access.
- **A disposable VM** for untrusted goals or repositories, with keys scoped to that use and spend
  limits set at the provider.

Use API keys with provider-side spend limits for long unattended runs. Octoswarm's own run limits
(`--max-cost` and friends) are opt-in and graceful, not a billing control.

## Keys

- Octoswarm reads keys from the environment and from the repository's `.env` (or `--env-file`), and
  passes them to the agent CLIs through their environment. `.env` and `.env.*` should never be
  committed; Octoswarm's own repository ignores them, and `.env.example` lists the names.
- `doctor`, `octoswarm env` (unless `--show-values`) and the logs print key names, never values.
- Key values are not written to the event log, memory files, the tracker or the Docker images. The
  images contain no keys or logins; pass them at run time with `--env-file`, `-e` or a mounted CLI
  config directory.
- Config can give each agent kind, backend, role profile and the gates their own variables, and
  `env.inherit: false` keeps the rest of the host environment from agents. Reference secrets as
  `${NAME}` so the config file (which run manifests and dashboard launches copy) holds only names.
  See [Agent environment](configuration.md#agent-environment).
- Agents can read `.env` like any other file, and an agent can print what it reads. Octoswarm
  replaces known secret values with `[REDACTED]` in the event log and the raw agent logs: the value
  of every variable whose name contains KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL, PAT or AUTH, and
  every configured value that is credential-named or references one, when at least 8 characters
  long. Redaction matches exact values only; an agent that encodes or splits a key gets past it.
  Raw agent output is kept under `.octoswarm/runs/<run>/raw/` and shown in the tracker's log view.
  Treat run directories as sensitive, and do not give agents keys they do not need.
- Each coordination credential is generated per agent launch, passed to the CLI through per-run
  MCP config files (for Cursor, a temporary `.cursor/mcp.json` in the agent's worktree that is
  restored afterwards), and revoked when the agent exits.
- MCP isolation never edits your global CLI files or their authentication. Cursor agents get a
  per-agent `HOME` overlay that links your real home except `~/.cursor/mcp.json` and the plugin
  caches, so keychain and `CURSOR_API_KEY` logins work unchanged; the overlay is removed when the
  agent exits.

## The tracker and dashboard

The tracker (`run`, `ui`, `replay`) and the projects dashboard (`serve`) are HTTP servers that show
goals, plans, transcripts, logs and memory.

- **Loopback by default.** They bind to `127.0.0.1`. `--host` (or `OCTOSWARM_HOST`) changes that;
  binding beyond loopback logs a warning.
- **Reads are not authenticated.** Anyone who can reach the port can read every run it serves.
- **Answers are the only write.** A POST is accepted only when the Host and Origin headers are the
  server's own loopback address and the request carries the per-launch token. `/api/info` hands
  the token only to requests addressed to a loopback name. This stops other web pages, including
  DNS-rebinding attacks, from posting answers through your browser.
- **These checks stop browsers, not other programs.** A client that can reach the port can forge
  headers. On a non-loopback bind, use `--read-only` (`OCTOSWARM_READ_ONLY=1`), which hands out no
  token and refuses every POST. The dashboard image sets it.
- **Remote access:** an SSH tunnel to the loopback port, or an authenticating reverse proxy (with
  `--read-only` unless you need answers). Do not publish a tracker on a public interface.
- Static files are served only from the built UI directory; requests outside it get the app shell.

## Starting runs from the dashboard

`octoswarm serve --allow-launch` (or `OCTOSWARM_ALLOW_LAUNCH=1`) lets the dashboard start, stop
and resume runs and add tasks. That spends money on model calls and runs agents with the
permissions described above, so it is off by default and guarded more tightly than answers:

- **Opt-in.** Without the flag, every launch endpoint answers 403 and the UI shows no launch
  controls. `--allow-launch` cannot be combined with `--read-only`. `--launch-root` without
  `--allow-launch` is an error.
- **A secret per server.** Each `serve` start makes a random token (24 bytes). It prints the token
  and a one-time sign-in link, and writes the token to `~/.octoswarm/serve/<port>.token` with mode
  0600. The link sets an `HttpOnly`, `SameSite=Strict` session cookie and stops working once used.
  Pasting the token does the same. Scripts send `Authorization: Bearer <token>`. Tokens are
  compared in constant time. Sessions live in memory, so a restart signs everyone out.
- **Every mutating request needs the token or a session.** That covers start, stop, resume and
  add task, and also the read endpoints the launch form uses (the repository info and goal files).
- **Browser checks (CSRF and DNS rebinding).** Requests must be addressed to a loopback Host. An
  `Origin` header, when present, must equal that Host. A `Sec-Fetch-Site` other than
  `same-origin` or `none` is refused, and POST bodies must be `application/json`, so a plain form
  post from another site fails before the token is checked.
- **Loopback.** `serve` binds to `127.0.0.1` by default. With `--allow-launch` and a non-loopback
  `--host`, it warns. Launch requests are still accepted only for a loopback Host, so on a remote
  machine use an SSH tunnel.
- **Folders.** A run can start only in a git repository inside a `--root` or `--launch-root`
  folder, or one the dashboard already serves. Paths are resolved through symlinks first, and
  anything inside `.octoswarm` is refused. Goal files must be inside the repository and at most
  1 MB.
- **No secrets in the UI or API.** The launch form gets model names and whether each backend is
  installed, never environment values. Error output from a failed start is redacted. Every value
  of an environment variable (or `.env` entry) whose name contains KEY, TOKEN, SECRET, PASSWORD,
  CREDENTIAL or AUTH is replaced, and so is anything shaped like an `sk-…` key. Launch configs
  hold only what the form sent and the project's own config.
- **Audit trail.** Each start, resume, stop and task request records who asked in the run's event
  log. That is `via`, the OS user, the host, the client address, the user agent, the launch id and
  the command (see [dashboard](dashboard.md#what-is-recorded)). The `serve` log has one line per
  request.

Anyone who has the token can do what you can do in a terminal: run agents in the served
repositories at your cost. Treat it like an SSH key. Do not share the sign-in link, and restart
`serve` to revoke it.

## The coordination server

Each run's coordination server listens on loopback. Every top-level agent launch gets its own
bearer credential, which fixes its identity; requests without a valid credential are refused.
Leases are enforced at commit time by a pre-commit hook in each agent worktree. Coordination
configuration reaches the CLIs through per-run files; your global CLI configuration is not
modified.

## Data Octoswarm keeps

- `.octoswarm/runs/<run>/` in the repository: the event log, manifest, raw agent logs, the answer
  inbox and per-run CLI config. Octoswarm adds it to the repository's local git exclude list.
- Branches: `octoswarm/<run>/integration`, `octoswarm/<run>/<task>` and the orphan memory branch
  `octoswarm/<run>/memory`, plus `refs/octoswarm/wip/<run>/<task>` snapshots. `--push` (or
  `recovery.push`) pushes the integration and memory branches and the WIP refs to `origin`, so
  review what agents write to memory before pushing to a shared remote.
- `~/.octoswarm/` (or `OCTOSWARM_HOME`): the projects registry and the model probe cache.

Octoswarm sends no telemetry. Data leaves your machine only through the agent CLIs you run, git
pushes you ask for, and OTLP exports you request.
