# Getting started

This guide takes you from install to a finished run, then explains what happened and how to
steer the next one.

- [Requirements](#requirements)
- [Install](#install)
- [Check your setup](#check-your-setup)
- [Your first run](#your-first-run)
- [How a run works](#how-a-run-works)
- [Steering with the prompt](#steering-with-the-prompt)
- [When to use more agents](#when-to-use-more-agents)
- [Blockers and decisions](#blockers-and-decisions)
- [Results, memory and cleanup](#results-memory-and-cleanup)
- [Cost accounting](#cost-accounting)
- [Stopping and resuming](#stopping-and-resuming)

## Requirements

- **Node.js 22 or newer** and **git**.
- **At least one agent CLI**, installed and logged in or given an API key:
  [Claude Code](https://code.claude.com/docs), [Codex](https://developers.openai.com/codex),
  [Cursor CLI](https://cursor.com/docs/cli/overview),
  [Gemini CLI](https://geminicli.com/docs/) or [OpenCode](https://opencode.ai/docs/cli/).
  See [backends](backends.md) for what each one supports.
- A git repository to work in. Octoswarm commits on its own branches and only touches your
  branch when a run completes (see [How a run works](#how-a-run-works)).

Octoswarm itself needs no API key. It runs the agent CLIs you already use, with their logins,
subscriptions and settings.

## Install

Octoswarm is not on npm yet. Build it from a clone and link it onto your `PATH`:

```sh
git clone https://github.com/hileamlakB/octoswarm.git
cd octoswarm
pnpm install --frozen-lockfile
pnpm build
npm link
octoswarm --version
```

Once a release is published, `npm install -g octoswarm` (or `npx octoswarm <command>`) will replace
these steps.

To run Octoswarm in Docker, or only its dashboard, see [deployment](deployment.md).

## Check your setup

```sh
cd ~/work/my-project
octoswarm doctor
```

`doctor` prints what the planner will be able to use:

- each backend with its version, or "not installed";
- each known model with a probe result (one tiny request per model; `--no-probe` skips them);
- a sandbox check per backend: one model runs `echo` through its shell tool, as Octoswarm will
  invoke it;
- which API keys are present (names only, never values), the machine's CPUs, memory and free
  disk, and the git identity commits will use;
- the planner that `run` would pick;
- the gates checked before each merge and before the run completes, with a warning when nothing
  runs your tests.

To have runs test their work, run `octoswarm init` once: it writes `.octoswarm/config.json` with
gates taken from your `package.json` scripts, Makefile, Cargo or Go project. See
[quality gates](configuration.md#quality-gates).

Fix anything marked `FAILED` before your first run; [troubleshooting](troubleshooting.md) lists
the usual causes.

## Your first run

```sh
octoswarm run "Add input validation to the signup form, with tests"
```

Octoswarm prints a tracker URL (`http://127.0.0.1:4317`). Open it, or pass `--open`, to watch the
agent graph live. When the run finishes it prints where the result landed:

```text
Run 20261018-101500-add-input-validation: completed (planner reported the goal complete)
  tasks done: 2/2   agents: 4   cost: $1.84
  landed on main (3f2a9c1e)
  details: octoswarm result 20261018-101500-add-input-validation
```

Everything about the run lives in `.octoswarm/runs/<run-id>/`, which Octoswarm adds to the
repository's local git exclude list. Other useful commands:

```sh
octoswarm runs                  # runs in this repository
octoswarm status                # the latest run: tasks, agents, cost, choices, what needs you
octoswarm result                # where the code landed and how to run it
octoswarm ui                    # reopen the tracker for this repository
octoswarm --help                # every command and flag
```

Want to look around before spending anything? `octoswarm replay examples/demo` (from a source
checkout, or `$(npm root -g)/octoswarm/examples/demo` after a global install) opens a **simulated**
run in the tracker. No models were called to make it; the tracker labels it "Simulated demo".

For a small real run to try first, [`examples/quickstart`](../examples/quickstart) is a tiny
project with one failing test for the agents to fix.

## How a run works

1. **Discover.** Octoswarm checks which backends are installed and which models answer (the
   same catalog `doctor` prints).
2. **Plan.** A planner agent reads the repository and the goal and returns a plan: tasks with
   dependencies, owned paths, a backend and model per task, and run-level choices (concurrency,
   subagents). Every choice is recorded with who made it, you or the planner, and why.
3. **Work.** Each task gets a fresh worker in its own git worktree and branch, started from
   everything merged so far. Workers finish by writing a handoff (`HANDOFF.md`) or a blocker note
   (`BLOCKED.md`).
4. **Merge.** Finished branches pass their gates (several at once) and merge one at a time into
   the run's integration branch while other tasks keep running. A conflict, blocker or failure goes back to the planner, which adds or
   cancels tasks.
5. **Land.** When the goal is met and any completion gates pass on the integration branch (a
   failure goes back to the planner), the integration branch fast-forwards the branch you started
   from (`--no-land` keeps it separate), worktrees are removed, and `octoswarm result` says where
   the project is and how to run it.

With no flags, the planner is the first working entry of `codex:gpt-6-astra`,
`claude-code:claude-opus-5-5`, `codex:gpt-5.5`, `claude-code:claude-sonnet-5-5` (change the order
with `catalog.plannerPreference`), and the planner picks every worker's backend and model from
what `doctor` found. [Architecture](architecture.md) covers the internals.

## Steering with the prompt

Octoswarm has no fixed team shape. The planner decides how to split the work, which backend and
model each task gets, how many workers run at once and whether they use subagents, and it says
why. To steer it, say what you want in the goal:

```sh
octoswarm run "Add OAuth login. Plan with Codex, write the code with Claude Opus, at most 2 workers."
octoswarm run "Fix the flaky date tests. One agent, no subagents."
octoswarm run "Port the parser to Rust. Use Gemini for the research tasks and OpenCode for the rest."
```

Choices taken from the goal are recorded with source `user` and shown in `status` and the
tracker's Result view. Flags fix a choice outright and override the planner: `--planner`,
`--worker`, `--workers`, `--concurrency`, `--subagents`, `--max-agents`, `--solo`. See
[configuration](configuration.md) for all of them.

Give a run a short title with `--title`, or start the goal with a `# Title` or `title:` line;
otherwise the planner names it.

The harness enforces only what you ask for:

- **Run limits** (cost, tokens, wall time, agent count, plan revisions) are opt-in, from a flag,
  the config or a limit stated in the goal. None is set by default. When one is reached the run
  stops gracefully and can be resumed.
- **Per-task effort estimates** in a plan are advice. The worker sees "planned effort: about 20
  minutes" as a guide; the harness never stops or retries a task for exceeding it.
- **Safety, not policy:** an agent that produces no output for `recovery.hungMinutes` (default 20)
  is stopped and retried, and a task gets a bounded number of attempts (`maxAttempts`, default 2).

The planner and worker instructions are Markdown templates. `octoswarm prompts --init` copies them
to `.octoswarm/prompts/` in your repository, where your edits replace the defaults for that
repository. Only the output contracts the orchestrator parses (the plan JSON, `HANDOFF.md`,
`BLOCKED.md`) are appended in code.

## When to use more agents

The planner is told that wall-clock time matters. It plans the shortest critical path: independent
units of the goal become parallel lanes, and many small tasks run at once. A small or tightly
coupled change stays one task, and the run ends as soon as that task merges. `--solo` skips the planner
entirely: one worker gets the whole goal.

More agents pay off when the work has parts that are genuinely independent (disjoint files,
separate packages, a backend and a frontend against an agreed interface) or is too large for one
session. Subagents help inside a task for broad research, an independent review, or tests written
alongside code. If a run spawns more than you expected, the efficiency lines in `status` show
where the spend went, and a sentence in the goal ("one task", "no subagents") is enough to change
it next time.

## Blockers and decisions

A worker that cannot continue writes `BLOCKED.md` and its task stops as blocked. Agents make most
calls themselves. When one is really yours, they ask it under `## Needs a decision` with lettered
options and a recommendation:

```md
## Needs a decision
- Q: Should saves sync across devices?
  Options: A) Local saves only for now B) Sync through the existing account service
  Recommended: A, because no backend work is planned for this release.

## Notes
- Save files are versioned; bump SAVE_VERSION when the format changes.
```

Nothing waits for you by default. On its next pass the planner goes ahead with the recommended
option and records `default taken: …` in `decisions.md`. Answer whenever you like, from the CLI or
the tracker; a later answer reaches the planner as an override. Notes (caveats, risks, FYIs) are
never questions and need no answer.

```sh
octoswarm blockers                                   # blocked tasks and decisions (--notes lists notes)
octoswarm answer q12 B                               # pick option B
octoswarm answer q12 "SQLite, but keep the schema portable"
octoswarm answer gamma "Use STAGING_KEY from .env.staging" --requeue
octoswarm answer gamma "Drop it, out of scope" --cancel
```

- `--requeue` puts the blocked task back in the queue. Its next worker gets the original
  `BLOCKED.md` and your answer.
- `--cancel` cancels the blocked task. Without either flag an answer to a blocked task is a note.
- Every answer is recorded in `decisions.md` as coming from you and goes to the planner on its
  next pass. `--run <id>` picks a run other than the latest.

A running orchestrator applies an answer within a second. For a stopped run the answer is saved
and applied by `octoswarm resume`. Each answer is applied exactly once, even if the orchestrator
crashes mid-apply. To have the planner wait for you instead of taking defaults, pass
`--wait-for-user` (or set `waitForUser: true`, or ask for it in the goal).

The tracker has the same controls: see [dashboard](dashboard.md#needs-you-answering-from-the-ui).

### Full autonomy

To never be asked anything, pass `--autonomous` (or set `"autonomy": "full"` in the config; a
`resume` picks up a changed config):

- Workers' handoffs have **Decisions made** (the choice and a one-line reason) instead of
  **Needs a decision**. A question an agent would have put to you goes to the planner (`send` to
  `orchestrator`, or to `user`, which reaches the same place), or to its parent if an agent
  spawned it. Nothing waits for an answer.
- The planner answers agents' questions and blocked tasks in its plan's `answers`. Each answer is
  recorded in `decisions.md` with its reason, and a blocked task is requeued with the answer in
  its brief. A question it leaves unanswered takes its recommended option after that pass.
- Something only a human can do (a credential, a paid account, a legal or licence call the spec
  does not cover) is listed under **Blocked on operator** and worked around. Those items are in
  `operator.md`, in `octoswarm blockers` and `status`, in the dashboard and in `octoswarm result`.
  They never block the run.
- `octoswarm feedback`, `steer` and the dashboard's Send feedback work as before, and an
  `octoswarm answer` still overrides a decision.

## Results, memory and cleanup

- **Result.** `octoswarm result [run]` (and the tracker's Result view) shows the outcome, where
  the code landed, the merged tasks, how to run the project (from the workers' handoffs) and the
  decisions left for you.
- **Memory.** Shared memory (goal, plan, decisions, facts, notes, decisions needed, handoffs)
  lives on its own orphan branch, `octoswarm/<run>/memory`, so it never enters your product
  history. Each memory commit is a checkpoint; `git log octoswarm/<run>/memory` is the run's lab
  notebook.
- **Cleanup.** After a completed run, task worktrees are removed (`cleanup`: `on-success` by
  default, `always` or `never`; `--keep-worktrees` keeps them). The integration and memory
  branches stay, and so do task branches that never merged. `octoswarm clean [run|--all]` removes
  leftover worktrees of finished runs; `--branches` also deletes their task and integration
  branches.
- **Tracker after the run.** In a terminal, the tracker keeps serving after the run ends until
  you press Ctrl-C. A background run hands it to a detached `octoswarm ui` on the same port.
  `--close-ui` stops it with the run.

## Cost accounting

Cost comes from what each backend reports. Claude Code and OpenCode report dollars; Codex,
Cursor and Gemini CLI report tokens, priced from `pricing` (built in for the default Codex and
Claude models and Cursor's `composer-2.5`). Codex and Cursor report usage only when a turn ends,
so while they work the tracker shows a live estimate from the streamed text, marked "estimated",
replaced by the reported figure at turn end. Tokens with no reported cost and no price show as
"n/a" (or "$1.20 + n/a" in totals), never as $0.

The tracker labels each cost "reported by CLI" or "estimated" with the date of the price table
(the run header, the agent panel and the result's "How counted" row). The built-in prices are
the Standard-tier list prices (no batch, flex or priority discounts or premiums), including cache
writes. Claude Code and Codex report a resumed session's totals across all its processes, so each
session is counted once. Codex leaves context-compaction requests out of its reported totals; on
long sessions they add about 1-2% that Octoswarm cannot see.

## Stopping and resuming

Ctrl-C stops a run gracefully: no new work starts, running agents get a grace period
(`budget.stopGraceMinutes`, default 10), then they are stopped. A second Ctrl-C stops them now.

A run also survives `kill -9`, a closed laptop or a reboot. Continue it with:

```sh
octoswarm resume            # the latest unfinished run
octoswarm resume <run-id>
```

Resume reads the config file the run started with (recorded in its manifest) unless you pass
`--config`. `octoswarm run --goal-file GOAL.md` reads the goal from a file instead of the command
line. The dashboard can also stop, resume and start runs; see
[starting and controlling runs](dashboard.md#starting-and-controlling-runs).

Resume restores saved work in progress, continues interrupted agent sessions where the backend
supports it, and never merges a task twice. The details are in
[architecture](architecture.md#long-running-runs-and-resume).
