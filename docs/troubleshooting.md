# Troubleshooting

Start with `octoswarm doctor` in the repository. It shows each backend's version, which models
answer, whether each sandbox can run a command, which keys are present and the git identity. Most
problems show up there with a suggested fix.

For more detail, run with `OCTOSWARM_LOG_LEVEL=debug`. Each agent's raw output is kept in
`.octoswarm/runs/<run>/raw/`, along with each agent's full brief (`<agent>.brief.md`; the event log
keeps the first 20k characters). `octoswarm status` summarizes a run.

## A backend is "not installed"

The CLI is not on `PATH` for the shell running Octoswarm. Install it, or point Octoswarm at it:
`--claude-bin /path/to/claude` (or `OCTOSWARM_CLAUDE_BIN`, or `backends.claude-code.command`);
the same pattern works for `--codex-bin`, `--cursor-bin`, `--gemini-bin` and `--opencode-bin`.

## A model needs a newer CLI

`doctor` warns when a model needs a newer CLI than the binary it found, for example
`claude-opus-5-5 needs claude-code 2.1.280 or newer`. Install a newer CLI under
`~/.octoswarm/tools` without touching the global one (`npm install --prefix ~/.octoswarm/tools
@anthropic-ai/claude-code`); Octoswarm prefers it over `PATH`. Or set `backends.<id>.command`.

## A model probe fails

`doctor` classifies the failure and prints a fix:

| Message | Cause | Fix |
| --- | --- | --- |
| the CLI version is too old for this model | The installed CLI predates the model | Update the CLI, or install a newer one separately and pass it with `--<backend>-bin` |
| the model id is not available to this backend | Typo, or your account has no access | Use a model id the CLI lists; check your plan |
| authentication failed | Missing or wrong key, or the CLI is logged out | Set the key in `.env` or the environment (`doctor` lists key names), or log the CLI in |
| the account is out of quota or credit | Billing | Top up or switch accounts |

Gemini CLI and OpenCode have no built-in model list, and Cursor probes only two models by default
(`doctor` lists the rest of the account's Cursor models). To use another model, name it in a role,
in `catalog.models`, or in the goal as `backend:model`.

A run that hits one of these mid-way stops with the same explanation. Fix it, then
`octoswarm resume <run>`.

## Codex: `bwrap: loopback: Failed RTM_NEWADDR`

Also `setting up uid map: Permission denied`. Codex's bubblewrap sandbox cannot start, typically
on Ubuntu 24.04 (`kernel.apparmor_restrict_unprivileged_userns=1`) or inside a container. Either
allow unprivileged user namespaces on the host, or set
`{ "backends": { "codex": { "sandbox": "bypass" } } }` (or `OCTOSWARM_CODEX_SANDBOX=bypass`) and
run Octoswarm in a container or as an unprivileged user. Read
[the tradeoff](security.md#the-codex-sandbox-bypass) first.

## "coordination capability could not be verified"

Octoswarm checks the CLI's `--help` for its MCP flags before passing it the coordination server.
The CLI is missing, too old, or a wrapper that does not forward `--help`. Update the CLI or point
Octoswarm at the real binary. The check runs once per executable for each Octoswarm process; a try
that times out or is killed is retried with 30 s and then 60 s limits, so only a CLI that fails all
three (or does not exist) stops the launch.

## Commits fail or use the wrong author

Runs commit with the repository's git identity. With none configured, Octoswarm sets a repo-local
`Octoswarm <octoswarm@localhost>` and logs it. Set `user.name` and `user.email` (or the
`GIT_AUTHOR_*` / `GIT_COMMITTER_*` variables) before running to use your own. `doctor` prints the
identity that will be used.

## "Run is locked by a live process"

Another orchestrator is driving that run. Stop it first (Ctrl-C in its terminal, or `kill <pid>`
with the pid in the message). A lock left by a dead process is taken over automatically.

## The tracker port is in use

Another tracker (often a finished run's background `ui`) holds the port. Use `--port <n>`, or stop
the old one: when a run hands its tracker to a background `ui` process, it logs that process's
pid and the `kill <pid>` command that stops it.

## "UI build not found"

You are running from a source checkout that has not been built. Run `pnpm build`.

## Answers do not go through from the tracker

The answer box needs a live run's tracker opened on a loopback address (`http://127.0.0.1:...` or
`http://localhost:...`). It is read-only for replays, finished runs, `--read-only` trackers and
the dashboard Docker image, and for any page reached by IP or domain name. Through a remote server,
use an SSH tunnel (see [deployment](deployment.md#remote-server)). `octoswarm answer` works in
every case.

## A run stopped

`octoswarm status` shows the reason. Common ones:

- **interrupted by user (Ctrl-C)** or **received SIGTERM**: resume with `octoswarm resume`.
- **a backend cannot run** (auth, quota, sandbox, missing CLI): fix it, then resume.
- **planner added no runnable work**: every remaining task is blocked or failed. Check
  `octoswarm blockers`, answer with `--requeue`, then resume.
- **a run limit was reached**: only when you set one; resume with a higher limit.

## Stale git locks

A git process killed mid-command (an orchestrator restarted with SIGKILL, an OOM kill) leaves its
lock file behind, and git refuses every later command in that checkout: `Unable to create
'.../index.lock': File exists`. Octoswarm cleans these up itself:

- When a session starts, and again after a resume stops the processes the earlier session left,
  it removes stale `index.lock` and `HEAD.lock` files in the repository's `.git` and in the run's
  worktrees (`_memory`, `_integration`, `_planner`, tasks), plus ref locks (`refs/**/*.lock`,
  `packed-refs.lock`). They are listed in a `git_locks_removed` event and a log line.
- A lock is stale when no running git process could own it: none works in, or names, the
  checkout the lock belongs to (read from `/proc` on Linux, `ps` and `lsof` elsewhere). When that
  cannot be told, or for a ref lock (git holds those only for an instant), a lock older than
  10 minutes is stale. A lock a live git process may hold is kept.
- A git command Octoswarm runs that finds its lock taken is tried again 5 times over about 10 s,
  and immediately if the lock turns out to be stale.
- Memory commits are bookkeeping: one that still fails is a `bookkeeping_failed` warning, not a
  failed run. The memory files stay on disk, and the commit is tried again after 30 s (doubling,
  at most 5 minutes) or with the next memory commit. Committing a worker's leftovers that fails
  retries the attempt. Merge and gate failures keep their own handling.

To clear a lock by hand, first check that no git process runs in that checkout
(`pgrep -a git` or `lsof +D <worktree>`), then delete the file.

## A damaged event log

A run's state is its `events.jsonl`. A full disk or an I/O error can cut a write short, and older
versions then appended the next event to the same line. Every reader (`status`, `resume`, the
dashboard) skips such torn records and keeps the complete events around them, including one
glued after a torn prefix, and logs "Event log has torn records" with the line numbers. When the
run is resumed, the log is rewritten without them; the original is kept beside it as
`events.jsonl.torn-<time>`, and a torn last line as `events.jsonl.torn-tail-<time>`. Events that
were never written completely are lost: their tool output or status change is missing from the
timeline.

An append that fails now is cut back to the last complete event at once, so no torn record is
left behind, and the run starts no new agent until the log takes writes again
(it retries every 15 seconds and records `event_log_recovered`). Free disk space (see
[disk space](resources.md#disk-space)) and the run carries on; if the orchestrator exited,
resume it.

A log with no complete event in it cannot be read at all. `status` then exits with code 3 and
says the run's state cannot be read; that is never the same as no run. Restore the log from a
backup beside it, then resume. `octoswarm run` refuses to start a new run while the latest one is
unreadable; pass `--allow-unreadable` to start one anyway.

## Supervising a run

A script that restarts a run (a systemd unit, a cron job, a watchdog) should ask the CLI rather
than read `.octoswarm/runs` itself:

```bash
octoswarm status --json --repo /srv/repo
```

It prints one JSON object and exits with:

| Code | Meaning | `status` in the JSON |
| --- | --- | --- |
| 0 | The run was read | the run's status; `running` with `"live": false` means the orchestrator is gone (crashed or killed) |
| 1 | Unexpected error | none |
| 2 | Usage or config error, or the run is locked | none |
| 3 | The run's state cannot be read | `unreadable`, with `runId` and `error` |
| 4 | There is no run (or none with that id) | `none` |

Every other command uses the same codes. Treat 3 as "stop and call a human": starting a new run
would leave the old one's work behind. Resume (`octoswarm resume <run-id>`) only on code 0 with a
status that is not `completed`, or with `"live": false`.

## An agent seems stuck

A long response is not silence: while an agent thinks or writes (a planner writing a large plan
can take many minutes in one turn), its card says so, with how long and how many tokens so far:
"Writing plan · 4m 12s · 18k tokens". A tool call running longer than 30 seconds shows its own
elapsed time. If the status adds "quiet 3m", the stream itself has stopped moving.

The tracker shows how long each running agent has been silent. An agent with no output for
`recovery.hungMinutes` (default 20) is stopped and its task retried. Long silent steps (big builds,
slow test suites) may need a higher value. A stopped agent that had already committed its work
and written `HANDOFF.md` is not retried: its branch goes through the gates and merges ("merged
with caveats" in the plan).

An agent whose process stays alive after its final result is not hung: it is stopped after
`recovery.resultGraceSeconds` (default 60) and its result is used. The log shows "process stayed
alive ... after its final result".

## Tasks stay queued, or Blender or Godot waits

When the run is near its memory or process limit, new tasks and spawns queue and heavy commands
print "octoswarm: waiting for memory before starting ...". The run header shows memory in amber
or red; hover it for the numbers. Work starts by itself once memory drops below
`resources.resumePercent`. If memory is used by something outside the run, free it, or raise
the run's limit (for example the systemd slice's `MemoryMax`). If an agent's processes were
killed for memory (`resource_oom_kill` in the timeline, exit code 137), its task resumes when
there is room. See [machine resources](resources.md).

## Leftover worktrees or branches

`octoswarm clean [run|--all]` removes worktrees of finished runs; `--branches` also deletes their
task and integration branches. Memory branches are kept. During a run, abandoned attempts' and
merged tasks' worktrees are pruned on their own (uncommitted or untracked files go to the task's
WIP ref first; the prune report says why one stays); `octoswarm prune --dry-run` shows what qualifies and how much
disk the run's worktrees use (see [pruning](configuration.md#pruning-abandoned-attempts)). `git worktree prune` cleans up entries
for worktree folders you deleted by hand.

## Docker

- **Dashboard shows no projects:** check the mount (`-v /srv/projects:/projects:ro`) and that each
  project has `.octoswarm/runs/` and sits directly under the root (roots are scanned one level
  deep). `docker exec octoswarm ls /projects` shows what the container sees.
- **Permission denied in `/repo`:** the container user is uid 1000. On Linux, run with
  `--user "$(id -u):$(id -g)" -e HOME=/tmp`.
- **The container is unhealthy:** the healthcheck polls `http://127.0.0.1:$OCTOSWARM_PORT/api/info`.
  If you changed the port with `--port`, set `-e OCTOSWARM_PORT=<n>` instead.
- **The tracker disappears when the run ends:** detached containers exit with the run. Run with
  `-it`, or open the finished run with `octoswarm ui`.

Still stuck? Open an [issue](https://github.com/hileamlakB/octoswarm/issues) with the output of
`octoswarm --version` and `octoswarm doctor`.
