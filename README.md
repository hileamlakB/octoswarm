# Octoswarm

[![CI](https://github.com/hileamlakB/octoswarm/actions/workflows/ci.yml/badge.svg)](https://github.com/hileamlakB/octoswarm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Octoswarm runs coding agents (Claude Code, Codex, Cursor, Gemini CLI, OpenCode) in parallel git
worktrees, with a planner that splits the work, gates that check each branch before it merges, and
a live dashboard.

It is for changes too big for one agent session, where you want several agents working at once
without stepping on each other. Each task gets its own worktree and branch, nothing reaches your
branch until its checks pass, and every step is logged before it happens, so a run that takes
hours can crash and resume. Octoswarm drives the agent CLIs you already use, with your logins and
settings. It doesn't call models itself or need an API key of its own.

![The agent graph of a real run](docs/images/dashboard-graph.png)

A real run two hours in: workers for the ready tasks, some with subagents, and the five tasks
merged so far on the integration branch at the right.

## Install

You need Node.js 22 or newer, git, and at least one of the supported agent CLIs, installed and
logged in. Octoswarm runs on Linux and macOS. There is no npm release yet, so build it from a
clone:

```sh
git clone https://github.com/hileamlakB/octoswarm.git
cd octoswarm
pnpm install --frozen-lockfile
pnpm build
npm link        # puts `octoswarm` on your PATH
```

To run it in Docker instead, see [deployment](docs/deployment.md).

## Quick start

In the repository you want to work on:

```sh
octoswarm doctor    # which backends and models work on this machine
octoswarm init      # write .octoswarm/config.json with test gates from package.json, Makefile, Cargo or Go
octoswarm run "Add input validation to the signup form, with tests"
```

`run` prints the tracker's address, `http://127.0.0.1:4317`; open it, or pass `--open`. When the run
completes, your branch is fast-forwarded to the result and `octoswarm result` says what landed.
`octoswarm serve` starts one dashboard for every project on the machine, on port 4318.

[`examples/quickstart`](examples/quickstart) is a tiny project with one failing test, for a first
run that costs very little. From the clone, `octoswarm replay examples/demo` opens a generated
run in the dashboard without calling any model.

## How it works

```text
goal ──> planner ──> workers, one worktree each ──> gates ──> integration branch ──> your branch
            ^                                                        |
            └──────────── merge conflicts, blockers, failures ───────┘
```

The planner is an agent run read-only. It returns a plan: tasks with dependencies, the paths each
one owns, the tests to run, and a backend and model for each. The orchestrator around it is plain
code and imposes no team shape; the number of workers, the models and the use of subagents come
from the plan or from you.

Each ready task gets a fresh worker in its own worktree, started from everything merged so far. It
finishes by writing `HANDOFF.md`, or `BLOCKED.md` if it can't continue. By default, finished
branches merge at once into an optimistic merge queue and are tested before promotion to your base
branch (`merge.mode`: `"gated"` restores per-branch gates and batching). Conflicts, blocked tasks
and failures go back to the planner, which revises the plan. When the goal is met and the
completion gates pass, your branch is fast-forwarded (`--no-land` skips this).

Every event is fsynced to `.octoswarm/runs/<run>/events.jsonl` before the orchestrator acts on it,
and the dashboard is built from the same log. `octoswarm resume` continues after Ctrl-C,
`kill -9` or a reboot without repeating a merge. See [architecture](docs/architecture.md).

## Steering a run

Say what you want in the goal and the planner follows it:

```sh
octoswarm run "Add OAuth login. Plan with Codex, write the code with Claude Opus, at most 2 workers."
```

Flags such as `--planner`, `--worker`, `--concurrency` and `--solo` fix a choice outright. Limits
on cost, time and agent count are off unless you set them (`--max-cost`, `--max-hours`,
`--max-agents`). Mid-run, `octoswarm steer <agent-id> "..."` messages one agent and
`octoswarm feedback "..."` tells the planner. When an agent needs a decision it offers a
recommendation, which the planner takes rather than waiting; you can override it later with
`octoswarm answer`. In the other direction, agents post notable findings, handoffs and questions
to your inbox with `message_human`: the dashboard's Inbox (with desktop notifications) and
`octoswarm inbox` show them. When they need something only you can provide (a credential, dataset
access, compute, budget), they file a resource request: the dashboard's Requests view and
`octoswarm requests` say what, why and how, and `octoswarm request fulfill <id> --from-file <path>`
installs a secret where the run reads it without printing it.

## Configuration

Nothing is required. `.octoswarm/config.json`, from `octoswarm init` or written by hand, sets
gates, models per role, prices and limits; flags override it. `octoswarm prompts --init` copies the
planner and worker prompts into the repository for editing.

- [Getting started](docs/getting-started.md): a first run in detail, decisions, results, cost
- [Configuration](docs/configuration.md): every config key, flag and environment variable
- [Backends](docs/backends.md) and [Cursor](docs/cursor.md): models and what each CLI supports
- [Dashboard](docs/dashboard.md): the tracker, the projects view, launching runs from the UI
- [Coordination](docs/coordination.md): the optional message box and leases for agents
- [Machine resources](docs/resources.md) and [forked starts](docs/forking.md)
- [Deployment](docs/deployment.md), [security](docs/security.md) and
  [troubleshooting](docs/troubleshooting.md)
- [Architecture](docs/architecture.md): event schema, lifecycle, memory and recovery

## Backends

Any backend can be the planner or a worker, and one run can mix them.

| Backend | Runs | Status | Cost |
| --- | --- | --- | --- |
| `claude-code` | `claude -p` | Used most in real runs | Reported by the CLI |
| `codex` | `codex exec` | Used in real runs | Priced from tokens |
| `cursor` | `agent -p` | Used in real runs | Priced from tokens |
| `gemini-cli` | `gemini` | Tested against upstream examples and synthetic streams only | Priced from tokens |
| `opencode` | `opencode run` | Tested against upstream examples and synthetic streams only | Reported by the CLI |

Token prices come from a built-in table of list prices that the config can override. A model
without a price shows "n/a" rather than $0.

## Status and limitations

Octoswarm is pre-1.0: flags, config keys and the event format may change, and nothing is published
to npm or a container registry yet.

Workers run with edits and shell commands auto-approved, with no sandbox beyond what each CLI
provides, so treat a run like giving someone a shell in the repository ([security](docs/security.md)).
Costs priced from tokens are list-price estimates that don't reflect subscriptions or discounts.
Process management relies on POSIX process groups, so Windows is not supported. The dashboard
binds to `127.0.0.1`; on a remote machine, use an SSH tunnel.

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test         # offline: no agent CLI, API key or network needed
pnpm build
```

The tests cover backend parsers against recorded CLI streams, whole runs against a fake backend,
and a chaos test that kills the orchestrator at random points and checks the run still completes.
See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and
[SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md).
