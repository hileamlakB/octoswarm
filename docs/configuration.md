# Configuration reference

Octoswarm works with no configuration. Everything here is optional: use it to pin models, add
worker profiles, point at specific CLI installs, or change how runs recover.

Settings are applied in this order, later ones winning:

1. built-in defaults;
2. the config file;
3. command-line flags;
4. for backend executables, `OCTOSWARM_*_BIN` environment variables (below flags, above the
   config file).

Choices stated in the goal ("plan with Codex", "at most 2 workers") are read by the planner. A
setting fixed by a flag or the config file is marked explicit, and the planner cannot change it.

- [Quality gates](#quality-gates)
  - [Test tiers](#test-tiers)
  - [Merge modes (mergeInQueue)](#merge-modes-mergeinqueue)
  - [Merge batching](#merge-batching)
- [Config file](#config-file)
- [Command-line flags](#command-line-flags)
- [Environment variables](#environment-variables)
- [Prompt templates](#prompt-templates)

## Quality gates

By default a task merges as soon as it has commits, and the run completes when the planner says
the goal is met. Nothing runs your tests. Add gates so it does:

```json
{
  "gates": ["has-commits", "pnpm run typecheck", "pnpm test"],
  "completionGates": ["pnpm run build", "pnpm test"]
}
```

- **`gates`** run on each task branch, in its worktree, before it merges. A failure retries the
  task (up to `maxAttempts`) with the gate's output in the brief.
- **`completionGates`** run on the integration branch, with everything merged, before the run is
  marked complete. This applies even when the planner set `finishWhenDone`. A failure goes back to
  the planner with the command's output, and the planner adds tasks to fix it. After 3 failures in
  a row, or once the planner cannot run again (plan revision or agent limit, `--solo`), the run
  ends as failed.

A gate is a shell command string, `"has-commits"`, or an object with `"run"` or `"cmd"` and
optional `"name"`, `"paths"`, `"skipPaths"`, `"timeoutMinutes"`, and `"shards"` (see **Path
filters.**). A command passes on exit code 0.

**Gate kills.** A gate step that dies from SIGTERM or SIGKILL (or exits 143 or 137) that Octoswarm
did not send is an infrastructure fault, not a red result: usually another process's `pkill` or the
kernel's OOM killer. Octoswarm's own timeout and cancellation do not count. Octoswarm runs the gate
again, up to 2 more times with a short wait, and records a `gate_killed` event per kill with the
task, gate, signal, exit code, attempt, whether it retries, and `sender` when it is known (the OOM
killer, for a SIGKILL within a minute of a new OOM kill). Only a normal failure, or a kill on the
last run (its output then says so), fails the gate. This covers branch merge gates, batch checks,
handoff checks, promotion gates in `mergeInQueue` mode, integration gates and completion gates.
A sharded gate counts as killed only when every failed shard was.

**Path filters.** `gates`, `completionGates`, and `tests.smoke` / `merge` / `final` share the same
object form (`cmd` aliases `run`; set one). Without `paths` or `skipPaths`, the gate always runs.
Merge gates look at the files the task branch changed since it forked from its merge target
(`git diff <target>...HEAD`; a rename counts both names); completion gates at the files changed
since the run's base commit. If the diff
cannot be computed, the gate runs.

`paths` limit a gate to changes that match a glob; `skipPaths` exclude changed files from triggering
it. Candidates are changed files matching `paths` (all changed files when `paths` is omitted); the
gate runs when some candidate is not matched by `skipPaths`. Only `skipPaths`, with no changed
files: it runs. Globs match `tests.affected` and ownership (`*`, `?`, `**`; a directory pattern
covers paths under it; no braces or `!`). A non-applicable gate logs passed with
`skipped: true, reason: "paths"` (counts for the merge, not reused on the same tree). `name` is for
logs; identity and pass reuse stay on the command. If every merge gate is skipped, the merge is
still gated-ok; keep one cheap unfiltered gate (for example `has-commits` or typecheck).

```json
{
  "gates": [
    "has-commits",
    "npm run typecheck",
    { "name": "unit", "cmd": "npm test", "paths": ["src/**", "tests/**", "package.json"], "skipPaths": ["**/*.md"] },
    { "name": "ui e2e", "cmd": "npx playwright test", "paths": ["ui/**"] }
  ],
  "completionGates": [
    { "cmd": "npm run build", "skipPaths": ["docs/**", "**/*.md"] }
  ]
}
```

`octoswarm init` writes `.octoswarm/config.json` with gates suggested from the checks the repository
already declares: `package.json` scripts (`check`, `typecheck`, `lint` and `test` before merges;
`build` and `test` at completion, run with the repository's package manager), Makefile targets, or
Cargo and Go defaults. If a config already exists, it is left alone and the suggestions are
printed instead. `--gate <cmd>` and `--completion-gate <cmd>` add gates for one run.

Gates are optional. When no command gate or no completion gate is configured, `octoswarm doctor`
and the start of every run print a warning, and the run log shows it as well.

### Test tiers

`tests` splits a test suite by when it runs, so workers stop paying for the whole suite on every
change:

```json
{
  "tests": {
    "fast": ["pnpm vitest run --changed", "pnpm vitest run <path>"],
    "merge": ["pnpm run typecheck", "pnpm test"],
    "final": [{ "run": "pnpm exec playwright test --shard={shard}/{total}", "shards": 4, "timeoutMinutes": 40 }]
  }
}
```

| Tier | Who runs it | When |
| --- | --- | --- |
| `fast` | the worker | While iterating. The brief lists these commands and says to narrow them to the area changed. Octoswarm never runs them itself. |
| `affected` | both | Tests mapped to paths (below). The worker iterates with the ones for the paths it owns. Before a merge, Octoswarm runs the ones for the files the branch changed. |
| `smoke` | Octoswarm | On each task branch before it merges, whatever changed. |
| `merge` | Octoswarm | On each task branch before it merges, after `gates`, the affected tests and `smoke`. The brief tells workers not to run these, or the full suite, before they hand off. |
| `final` | Octoswarm | On the integration branch before the run completes, after `completionGates`, and every `finalEvery` merges if set. The full suite, browser and performance checks belong here. |

Workers are told not to run the full suite or a browser or end-to-end suite themselves unless
their task is that final verification. The planner is told not to create such tasks, because the
final tier covers them.

**Affected tests.** `affected` maps repository paths to the tests that cover them, so a change runs
only the tests that can notice it:

```json
{
  "tests": {
    "affected": [
      { "paths": "src/missions/m3/**", "run": "npm run test -- m3" },
      { "paths": ["src/**/*.ts", "tests/**/*.ts"], "run": "npx vitest related --run {changedFiles}" }
    ],
    "smoke": "npm run test:smoke",
    "final": "npm test && npx playwright test",
    "finalEvery": 4
  }
}
```

- Entries are ordered. Each file the branch changed (against its merge target) goes to the first
  entry whose `paths` match it, and every entry that got a file runs its `run` commands (one or a
  list; `timeoutMinutes` optional). Put specific paths first and catch-alls last.
- `{changedFiles}` is replaced by that entry's files, shell-quoted and space-separated, for runners
  that select related tests themselves: `vitest related`, `jest --findRelatedTests`,
  `pytest --picked`-style plugins, or a script of your own.
- `paths` use the same globs as task ownership: `*`, `?` and `**`.
- A changed file that no entry covers is not tested before the merge. The run log lists such files
  (`tests_selected`) as a warning. Add a catch-all entry such as `{ "paths": "**", "run": "npm test" }` if
  every change must be tested at merge.
- The brief lists the entries that overlap the task's `ownedPaths`, so precise ownership gives
  precise tests.

**`finalEvery`.** With `"finalEvery": N`, the final checks (`completionGates` and `final`) also run
on the integration branch after every N merges. A regression then surfaces while there is still
work to fix it, not only at the end. A failure goes to the planner as a trigger and does not count
toward the run's completion failures. Merges wait while the check runs (gates on other branches
keep running). Unset, the final checks run only at completion.

Each tier takes one command or a list. `merge` and `final` entries are gates (a string, or the
same object as `gates`, including `paths` and `skipPaths`), so a failure is handled the same way as
a failed gate.
`gates` and `completionGates` still work and run first; the tiers add to them.

**Reuse.** Octoswarm records the git tree a command passed on. When the same command is due on the
same tree again (a retry that changed no code, or a final command that already passed as a merge
command on the tree that merged), it is logged as passed and not run again. Only clean worktrees
count: uncommitted changes to tracked files disable reuse for that check. Failures are never reused.

**Sharding.** `"shards": N` runs N copies of the command in parallel in the same worktree, with
`{shard}` replaced by 1..N and `{total}` by N (also exported as `OCTOSWARM_SHARD` and
`OCTOSWARM_SHARD_TOTAL`). The check passes when every shard exits 0. Use it with runners that split
work themselves, for example `playwright test --shard={shard}/{total}`, `vitest run
--shard={shard}/{total}` or `jest --shard={shard}/{total}`. A command with `shards` above 1 must
contain `{shard}`.

### Merge modes (mergeInQueue)

By default (`merge.mode`: `"mergeInQueue"`), a finished task branch merges into the run's
integration branch **immediately** after handoff sync and checks, with only a clean merge and
`has-commits` checked on the branch. The integration branch is an optimistic **merge queue**: it
may hold work that has not been fully tested yet, and dependent tasks see each other's changes at
once. **Promotion** runs the test suite on the queue's head in the background; on pass the head
becomes **last green** and is **promoted** (fast-forwarded onto the branch the run started from when
`land` is true, with the same safety checks as end-of-run landing). On fail (`merge.promote.onFail`:
`"report"`, the only value), nothing is bisected, reverted or escalated: the base branch stays at
last green, the queue keeps taking merges, and the planner gets one message with the failing gate,
its output, the queue head, the last green commit and every merge since last green (task id, title,
branch and short SHA), so it can add the fix work. A head that fails again on the same gate is not
reported twice; a new failing head gets a new message. The next promotion runs on the usual
cadence.

In **`"gated"`** mode (the previous default behavior), each branch passes its merge gates (and
`merge.batch` when enabled) before it merges, and the starting branch is landed only at completion
when the final integration head passes `completionGates`.

| Key | Default | Meaning |
| --- | --- | --- |
| `merge.mode` | `"mergeInQueue"` | `"mergeInQueue"` or `"gated"`. |
| `merge.promote.everyMerges` | `6` | Promote after this many merges since the last promotion check. `null`: off. |
| `merge.promote.everyMinutes` | off | Promote after this many minutes since the last check, if merges landed. `null` or unset: off. |
| `merge.promote.onIdle` | `true` | Promote when nothing is running or merging and merges wait on the queue. |
| `merge.promote.onFail` | `"report"` | `"report"` (the only value): send the planner the failure and the merges since last green; nothing is reverted. |
| `merge.promote.redQueue.enabled` | `true` | What a red promotion sets off: classification, fix tasks and the fix-first hold (see [Red queue](#red-queue)). `false` (or `"redQueue": false`): only the report. |
| `merge.promote.redQueue.rerun` | unset | Command that reruns only the failing tests on the last green commit, with `{tests}` (test ids) or `{files}` (their files) filled in, shell-quoted. Exit 0: all passed there. Unset: tests are not classified (the rest still works). |
| `merge.promote.redQueue.rerunTimeoutMinutes` | `20` | Longest a rerun may take; past it the tests stay unclassified. |
| `merge.promote.redQueue.failingTests` | built in | Regex with one capture group for a failing test id in gate output. The built-in patterns read `path/file.ext::name` (pytest, GUT, ...), `FAIL path/file.ext` (jest, vitest) and `--- FAIL: TestName` (go). |
| `merge.promote.redQueue.maxTests` | `30` | Failing tests rerun per red promotion; the rest are reported unclassified. |
| `merge.promote.redQueue.autoFix` | `true` | After the planning pass that read a red report, each failing test no live task names gets a fix task, first in line. |
| `merge.promote.redQueue.autoFixAfterMinutes` | `30` | Add those fix tasks anyway when no planning pass answered the report in this long. |
| `merge.promote.redQueue.holdAfterFailures` | `2` | Fix-first hold after this many red promotions in a row. `0`: never by count. |
| `merge.promote.redQueue.holdAfterMinutes` | `120` | Fix-first hold once the base branch has not moved for this long while merges wait and the latest promotion is red. `0`: never by time. |

#### Red queue

When a promotion fails, three things happen (`merge.promote.redQueue`):

1. **Classification.** Octoswarm reads the failing test ids from the gate output and, with
   `rerun` set, reruns only those tests on the last green commit in a worktree of its own (through
   the gate runner, so it takes a heavy slot). A test that passes there is a **regression**, one that
   fails there too is **pre-existing** (flaky, or broken by the environment), one whose file is not
   there is **new**; otherwise **unknown**. Verdicts are cached per green commit, recorded as
   `promotion_classified`, and the planner's report lists each failing test with its verdict and the
   merges since last green that touched files named like it (suspect merges).
2. **Owned fixes.** The report asks the planner to give every failing test a task that names it: in
   the task's `fixes` list (or its objective). After the planning pass that read the report (or
   `autoFixAfterMinutes` without one), every failing test still unnamed gets an orchestrator fix task
   (`fix-<test file>`, `fix_task_created`): the test ids, their verdicts, the suspect merges and
   the end of the gate output. At most three per test.
3. **Fix-first hold.** After `holdAfterFailures` red promotions in a row, or once the base branch has
   not moved for `holdAfterMinutes` while merges wait and the last promotion is red, the queue
   holds (`queue_hold_started`): finished tasks that fix none of the failing tests wait to merge
   (`merge_held`; agents keep working, and held tasks don't count against concurrency); tasks that
   name a failing test and the orchestrator's fix tasks merge, and each such merge is promoted at
   once. The first green promotion ends the hold (`queue_hold_ended`) and the held merges go ahead.

For a runner without a test filter, a small wrapper that takes files works, e.g.
`"rerun": "bash tools/run-tests.sh {files}"`.

**How other settings map in each mode**

| Setting | `mergeInQueue` | `"gated"` |
| --- | --- | --- |
| `gates` (commands), `tests.smoke`, `tests.merge` | Run on promotion on the integration head (path filters use the diff since last green). `has-commits` stays per branch at merge. | Run on each task branch before merge (as today). |
| `tests.affected` | Worker iterates as today; Octoswarm runs matching tests at promotion on files changed since last green. | Runs on each branch before merge. |
| `integrationGates.gates` | Included in every promotion (schedule from `merge.promote`, not `integrationGates.everyMerges` / `everyMinutes` / `onFail`). | Background integration suite on its own schedule (see below). |
| `merge.batch` | Not used. | Batches disjoint branches for batch-stage gates. |
| `handoff.checks` | Per-branch checks before the branch enters the queue; keep cheap, fast failures here. | Same. |
| `completionGates`, `tests.final`, `tests.finalEvery` | Unchanged: run at completion on the integration head; the run completes only after the final queue head passes promotion and completion gates pass. | Unchanged. |
| `land` | Base branch advances during the run only to promoted (green) commits. | Base branch lands at completion when gates pass. |

If no promotion gates are configured (no command gates in `gates` / `tests.smoke` / `tests.merge`,
no `integrationGates.gates`, and no `tests.affected`), nothing is promoted mid-run: the integration
branch lands at completion as before, and a startup warning says nothing tests the merge queue.

`octoswarm status` shows a `queue:` line (last green, untested merges since, promoted commit,
promotions so far, the promotion running, the last failed promotion with its gate and head, and
the fix-first hold).
`octoswarm doctor` prints the merge mode and promotion gate summary.

#### Migration

**This changes the default** for existing configs that omit `merge.mode`. To keep the old
per-branch gating and landing only at completion, set:

```json
"merge": { "mode": "gated" }
```

If you already use `tests.merge`, `tests.smoke`, or command `gates`, those checks now run at
**promotion** on the integration head in `mergeInQueue` mode, not on each branch before merge. The
base branch can advance **during** the run, but only to commits that passed promotion; a stopped run
may already have fast-forwarded it. `integrationGates.everyMerges`, `everyMinutes`, and `onFail` are
ignored in queue mode; use `merge.promote` for the schedule instead.

**From the first `mergeInQueue` release:** a failed promotion is now only reported to the planner.
The bisect, revert and escalation steps are gone, so `merge.promote.onFail` accepts only `"report"`
(the default) and `merge.promote.escalateAfter` was removed; a config that sets `onFail` to
`"revert"` or `"fix"`, or sets `escalateAfter`, fails to load with a message saying so. Delete those
keys. The cadence defaults changed too: `everyMerges` is `6` (was `4`) and `everyMinutes` is off
(was `10`); set `"everyMinutes": 10` to keep a time-based promotion. `"gated"` mode and
`integrationGates.onFail` (`"fix"` / `"revert"`) are unchanged.

### Integration gates (tiered gating)

In **`mergeInQueue`** mode, `integrationGates.gates` run as part of every promotion on the
`merge.promote` schedule; `integrationGates.everyMerges`, `everyMinutes`, and `onFail` are not used
(see [Merge modes (mergeInQueue)](#merge-modes-mergeinqueue)). In **`"gated"`** mode, per-merge
gates stay fast and diff-scoped. A separate **integration gate** suite runs the heavy
checks on the integration branch head in the background: every `everyMerges` merges and/or every
`everyMinutes` minutes since the last check, whichever comes first, and only when new merges have
landed since that check. The suite also runs at run completion, after `completionGates`, and the run
completes only when it passes. It uses its own worktree on the integration head and does not block
merges. With `resources.heavy.gates`, it still waits for memory like any heavy command, but it has a
slot lane of its own (one check at a time, not counted against `resources.heavy.maxGates`), so a
long integration suite never takes a merge check's slot. Like promotions and completion checks, it
goes ahead of agents' heavy commands for a slot. It is off unless `integrationGates` is set.

Use it to take slow checks off the merge path. Keep the fast checks (lint, typecheck, export, unit
tests of what changed) in `gates` / `tests.merge`, and move the slow suite (headless engine tests, a
25-minute Blender render test, browser end-to-end) from there to `integrationGates.gates`:

```json
"tests": { "merge": ["pnpm lint", "pnpm typecheck", "pnpm export"] },
"integrationGates": { "gates": ["pnpm test:headless", { "cmd": "pnpm test:blender", "timeoutMinutes": 45 }], "everyMerges": 4, "everyMinutes": 60 }
```

On pass, the tested head becomes **last green**. On fail, Octoswarm bisects first-parent merges
on the integration branch between last green and the tested head to find the first bad merge, then
hands that merge back to the planner, with the gate output, to add a fix task (`onFail: "fix"`, default),
or also reverts that merge (`onFail: "revert"`; falls back to fix if the revert conflicts) and checks
the reverted head again. Bisect steps rerun only the failing gate. A head that keeps failing on the
same gate after its culprit was handed back is not handed back again.

Events: `integration_gate_started`, `integration_gate_result`, `integration_bisect_result`.
`octoswarm status` shows the last green SHA and how many merges have landed since.

Gate entries are shell commands (strings), `{ "name", "cmd", "timeoutMinutes", "shards" }` objects, or the
same object form as `completionGates`. They always run on the full
integration head (no `paths` / `skipPaths`).

```json
"integrationGates": {
  "gates": ["pnpm test:full", { "name": "e2e", "cmd": "pnpm e2e", "timeoutMinutes": 40 }],
  "everyMerges": 5,
  "everyMinutes": 30,
  "onFail": "fix"
}
```

### Merge batching

In **`mergeInQueue`** mode, batching is off: branches merge into the queue immediately (see
[Merge modes (mergeInQueue)](#merge-modes-mergeinqueue)). In **`"gated"`** mode, each ready task
branch is checked by its merge gates, then merged onto the integration branch one at a time. With **`merge.batch.enabled`** (default `true`), branches that wait for a merge-check
slot are batched: their expensive checks run once for several branches instead of once each.

Every merge check has a **stage**. `has-commits` and command gates with **`"stage": "branch"`** run
on each task branch on its own first, in its own worktree; put cheap checks that fail often there
(lint, typecheck, an export step). Only a branch that passes them may join a batch. The rest
(`"stage": "batch"`, the default for command gates, and the affected, `smoke` and `merge` tiers)
run on the batch.

A branch waits while **`merge.batch.maxInFlight`** batches or branches are in their gates (default:
`resources.heavy.maxGates` when merge checks take heavy slots, else no limit, so nothing waits and
nothing is batched). When a slot frees up, the waiting branches are grouped greedily in priority
order into a batch whose changed paths are pairwise disjoint (a task whose dependency is in the
same batch comes after it), up to **`merge.batch.maxSize`** (default `6`). The size used shrinks as
the recent batch failure rate rises (about 1/√rate, down to 1), so a run whose heavy checks often
fail stops paying for bisection.

Octoswarm merges the batch's branches in order onto the integration branch tip in a scratch
worktree, with the same merge as the integration branch (`merge.union` and `.gitattributes` merge
drivers apply). A branch that conflicts there, or whose `merge.derived` files need regenerating, is
dropped from the batch and goes through its own gates and the normal merge, conflict retries and
regeneration included. The batch-stage gates run once on the combined tree, with
affected tests and path filters (`paths` / `skipPaths`) seeing the union of changed paths. On a
pass the integration branch fast-forwards once and every task gets its own merge record. On a
failure the batch is bisected (halves, re-checked on top of the branches already found good): the
good branches land, and the culprits fail their gate and retry like an unbatched failure. If the
integration branch moved before a passing batch landed, its branches merge one by one as usual.

A batch of one behaves exactly as before. **`merge.batch.enabled`: `false`** (or `"batch": false`)
merges one branch at a time as before; **`maxSize`: `1`** has the same effect.

Each batch is logged as `merge_batch_started` (members, base commit, union of changed files,
dropped branches) and `merge_batch_result` (`landed`, `bisected` or `requeued`, with the branches
landed and the culprits). Its gate results and merges carry the batch id.

```json
{
  "gates": ["has-commits", { "run": "npm run lint", "stage": "branch" }, "npm test"],
  "merge": {
    "batch": {
      "enabled": true,
      "maxSize": 6,
      "maxInFlight": 2
    }
  }
}
```

`"batch": false` is shorthand for `"batch": { "enabled": false }`.

## Config file

Octoswarm reads the first of these that exists in the repository, or the file given with
`--config <file>`:

- `.octoswarm/config.json`
- `octoswarm.config.json`

A complete example (every key optional):

```json
{
  "roles": {
    "planner": { "backend": "codex", "model": "gpt-6-astra", "effort": "high" },
    "worker": { "backend": "claude-code", "model": "claude-opus-5-5" },
    "reviewer": {
      "backend": "cursor",
      "model": "<cursor-model>",
      "description": "Reviews implementation and tests"
    }
  },
  "workerPool": ["worker", "reviewer"],
  "subagents": "allowed",
  "gates": ["has-commits", "pnpm test"],
  "completionGates": ["pnpm run build", "pnpm test"],
  "backends": {
    "codex": { "command": "/opt/tools/codex" },
    "claude-code": { "settingSources": "project,local" }
  },
  "catalog": { "models": { "gemini-cli": ["<gemini-model>"] } },
  "recovery": { "checkpointMinutes": 5, "push": false },
  "cleanup": "on-success",
  "land": true
}
```

### Roles and workers

| Key | Default | Meaning |
| --- | --- | --- |
| `roles.planner` | `codex` / `gpt-6-astra`, effort `high` | The planner. When it is not set explicitly, `run` picks the first working entry of `catalog.plannerPreference`. |
| `roles.worker` | `claude-code` / `claude-opus-5-5` | The default worker profile. |
| `roles.<name>` | | Any other worker profile the planner may assign tasks to. |
| `roles.*.backend` | | `claude-code`, `codex`, `cursor`, `gemini-cli` or `opencode`. Any role can use any backend. |
| `roles.*.model` | | Model id as the backend's CLI expects it. OpenCode ids include the provider (`<provider>/<model>`). |
| `roles.*.effort` | | Reasoning effort hint: Codex `model_reasoning_effort`, Claude Code `--effort`, OpenCode `--variant`. Cursor encodes effort in the model id (`gpt-5.5-high`); Gemini ignores it. |
| `roles.*.extraArgs` | | Extra native CLI arguments for this profile, after the backend's `extraArgs`. |
| `roles.*.description` | | One line shown to the planner when it picks a profile for a task. |
| `workerPool` | all non-planner profiles | The models the planner may assign tasks to (see [Model pool](#model-pool)). The first entry is the default for tasks the planner leaves unassigned. |
| `solo` | `false` | Skip the planner and give the whole goal to one worker. |
| `concurrency` | unset | Most workers running at once. A value here or from `--concurrency` always binds. The same limit in the goal or your feedback binds too (the planner records it as a user `concurrency` choice). A limit the planner picks on its own is not applied: with no explicit or user limit, the resource governor (memory, CPU, disk admission) decides how many workers run. |
| `subagents` | `allowed` | `off`, `allowed` or `encouraged`: how workers are told to treat their CLI's native subagents. `off` is enforced where the backend allows it. |
| `limits.maxDepth` | unset | Flag subagent nesting deeper than this; `0` disables subagents. |

### Model pool

`workerPool` lists the models workers may use. The planner picks one per task, matching the model
to the task's size and risk, and records why (`profileReason`, shown as "Why this model" in the
dashboard). Each entry is a profile name, a `backend:model` string, or an object with an optional
description the planner reads when it chooses:

```json
{
  "workerPool": [
    { "model": "claude-code:claude-opus-5-5", "description": "Hard, cross-cutting or risky work" },
    { "model": "claude-code:claude-sonnet-5-5", "description": "Small, well-specified tasks" },
    { "model": "cursor:cursor-grok-4.6-high-fast", "description": "Fast output for scoped implementation with a clear brief: one module, level or asset family" },
    "codex:gpt-5.5"
  ]
}
```

The first entry is the default worker. Object entries also take `effort` and `extraArgs`. With one
model in the pool, or no pool and one worker, every task runs on that model, as before. Octoswarm
never adds models of its own: the pool is exactly what you list.

The same choice can come from the command line (`--workers claude-code:claude-opus-5-5,codex:gpt-5.5`)
or from the goal: "use Opus for the engine and Sonnet for content" makes the planner record those
models as the run's allowed workers and assign them per task.

### Escalation

`escalation` is an opt-in model ladder, weakest first. When an attempt fails a gate, ends early or
says its work is unfinished, and the task is retried, the retry runs on the ladder entry after the
failed attempt's model:

```json
{
  "maxAttempts": 3,
  "escalation": ["cursor:cursor-grok-4.6-high-fast", "claude-code:claude-sonnet-5-5", "claude-code:claude-opus-5-5"]
}
```

Entries take the same forms as `workerPool` (profile name, `backend:model`, or an object with
`effort` and `extraArgs`). Unset or empty, retries keep the same model, as before.

- A task whose model is not on the ladder is retried on its own model.
- The top of the ladder is retried on itself.
- An attempt that never ran (a git or spawn failure) is not the model's fault and is not escalated.
- Retries are bounded by `maxAttempts`: climbing from the first step to the top of an N-step ladder
  takes `maxAttempts` of at least N. Octoswarm warns when a ladder is set and `maxAttempts` is below 2.
- Ladder models are probed with the other roles, so a run fails at the start instead of escalating
  to a model that cannot run.

Each escalation is logged as `task_escalated` ("escalating a from x to y for attempt 2: reason").
The dashboard shows it under "Escalated" in the task panel and with an ↑ on the agent's model chip.
The planner brief lists the ladder.

### Runs

| Key | Default | Meaning |
| --- | --- | --- |
| `gates` | `["has-commits"]` | Checks a finished task must pass before it merges (see [Quality gates](#quality-gates)). A string is a shell command run in the task worktree, or `"has-commits"`. Object form: `run`/`cmd`, optional `name`, `paths`, `skipPaths`, `timeoutMinutes`, `shards`. |
| `completionGates` | `[]` | Commands run on the integration branch before the run is marked complete. Same object form as `gates` (commands only). A failure goes back to the planner; after 3 in a row the run fails. |
| `tests.fast` | `[]` | Commands workers iterate with (see [Test tiers](#test-tiers)). |
| `tests.affected` | `[]` | `{ "paths", "run", "timeoutMinutes" }` entries mapping paths to the tests that cover them; `{changedFiles}` placeholder. Workers iterate with the entries for their owned paths; merges run the entries for the changed files. |
| `tests.smoke` | `[]` | Commands run on every task branch before it merges, whatever changed. |
| `tests.merge` | `[]` | Commands Octoswarm runs on each task branch before it merges, after `gates`, the affected tests and `smoke`. |
| `tests.finalEvery` | unset | Also run the final checks on the integration branch after every this many merges. |
| `tests.final` | `[]` | Commands Octoswarm runs on the integration branch before the run completes, after `completionGates`. Entries in `merge` and `final` take `shards` with a `{shard}`/`{total}` placeholder. |
| `integrationGates` | unset | Heavy checks on the integration head on a schedule and at completion (see [Integration gates (tiered gating)](#integration-gates-tiered-gating)). Unset: feature off. |
| `integrationGates.gates` | | Non-empty list of commands (same forms as `completionGates`, plus `{ "cmd" }`). |
| `integrationGates.everyMerges` | unset | Run after this many new merges since the last integration gate check. |
| `integrationGates.everyMinutes` | unset | Run after this many minutes since the last check, if new merges landed. |
| `integrationGates.onFail` | `fix` | `fix`: planner fix task with gate output; `revert`: also revert the culprit merge (falls back to fix on conflict). |
| `merge.batch.enabled` | `true` | Group disjoint ready branches and run merge gates once on the combined tree (see [Merge batching](#merge-batching)). `false` or `maxSize` `1`: one branch at a time as before. |
| `merge.batch.maxSize` | `6` | Most branches in one batch; the size used shrinks as batches fail more often. |
| `merge.batch.maxInFlight` | `resources.heavy.maxGates`, else no limit | Most batches or lone branches in their batch-stage gates at once; branches past it wait and are batched. |
| `maxAttempts` | `2` | Attempts per task before it fails for good. An attempt that ends early but leaves commits and a handoff is gated and merged instead of retried. |
| `land` | `true` | Fast-forward the starting branch to the integration branch when the run completes. |
| `cleanup` | `on-success` | Remove worktrees after a completed run (`on-success`), after any run (`always`) or `never`. |
| `caches.nodeModules` | `clone` | Seed a new worktree's `node_modules` from the integration worktree, or the repository: `clone` (copy-on-write), `copy` or `off`. See [Shared caches](#shared-caches). |
| `caches.sandboxWritable` | `true` | Let sandboxed agents (Codex) write the per-user package caches and Playwright browsers. |
| `prune` | on | Remove abandoned attempts' and merged tasks' worktrees while the run goes on. See [Pruning abandoned attempts](#pruning-abandoned-attempts). |
| `waitForUser` | `false` | Let the planner leave decisions open and pause for your answer instead of taking the recommended option. |
| `autonomy` | `ask` | `full` (or `--autonomous`): agents never ask you. Their questions go to the planner (a spawned agent's go to its parent), which decides from the goal, the spec and memory, records each decision with its reason, and replies so the asker continues. Human-only needs (a credential, a paid account, a legal call) become non-blocking operator items. Cannot be combined with `waitForUser`. Takes effect on the next `run` or `resume`. See [Full autonomy](getting-started.md#full-autonomy). |
| `preflight` | `true` | Probe every role's model with a one-word request before planning. |
| `memoryBudgetChars` | `24000` | Characters of shared memory injected into each brief: a context size, not a spending cap. Each section (goal, plan, dependency handoffs, facts, decisions, ...) gets a guaranteed share; when memory is cut the run log warns and the agent panel shows "cut". Raise it for long runs whose decisions or facts get cut. |
| `worktreeRoot` | `.octoswarm/worktrees` | Where task worktrees are created, relative to the repository. |

### Merge conflicts

When a task's branch conflicts on merge into the integration branch, these settings control
in-session retries, generated and append-only files, loop breaking, and when merge tasks stop.
See [Merging and conflicts](merging.md).

| Key | Default | Meaning |
| --- | --- | --- |
| `merge.mode` | `"mergeInQueue"` | How branches reach the integration branch and when tests run (see [Merge modes (mergeInQueue)](#merge-modes-mergeinqueue)). `"gated"`: per-branch gates and batching as before. |
| `merge.promote.everyMerges` | `6` | In queue mode, promote after this many merges since the last check. `null`: off. |
| `merge.promote.everyMinutes` | off | In queue mode, promote on this minute interval when merges landed. `null` or unset: off. |
| `merge.promote.onIdle` | `true` | In queue mode, promote when the queue is idle. |
| `merge.promote.onFail` | `"report"` | In queue mode, a failed promotion is reported to the planner with the merges since last green; nothing is reverted. |
| `merge.promote.redQueue` | on | In queue mode, red promotions are classified, failing tests get fix tasks, and merges hold for fixes (see [Red queue](#red-queue)). |
| `merge.conflictRetries` | `2` | Times a conflicting task returns to its own session (same attempt) to rebase and resolve before the planner hears of it. `0`: fail and ask the planner for a merge task on the first conflict. |
| `merge.derived` | `[]` | Generated paths (globs plus optional `regenerate` command): keep the integration branch's side on conflict and rebuild after merge. |
| `merge.union` | `[]` | Append-only list files merged with git's union driver (both sides' added lines kept). |
| `merge.loopAfter` | `2` | After this many shared conflicts between two unfinished tasks, the later one waits for the other to land. |
| `merge.maxMergeTasks` | `2` | Merge tasks the planner may add for one original task's conflict chain; past this, conflicts need your attention instead of another merge task. |

### Replanning

The planner runs in short passes. Besides the built-in triggers (a task blocks, fails for good or
conflicts, every task has settled, the completion gates fail, the user answers or sends
feedback), these start a pass. The planner brief lists the triggers that are active.

| Key | Default | Meaning |
| --- | --- | --- |
| `replan.onMail` | `true` | Unread mail to the orchestrator starts a pass once no new mail has come for `quietSeconds`, and at the latest after five quiet periods. |
| `replan.onDecisions` | `true` | A merged handoff that raises "Needs a decision" items starts a pass, batched the same way. |
| `replan.onUnderutilized` | `true` | Workers could take more tasks, but pending tasks wait only on dependencies with no technical need behind them (declared `order`, or disjoint owned paths with no shared interface). Once that has held for `quietSeconds`, a pass asks the planner to drop those edges (`unblock`) or split the tasks they wait on. Raised once per set of waiting tasks. |
| `replan.quietSeconds` | `60` | The quiet period for the triggers above. |
| `replan.afterMerges` | unset | A pass after every N merges into the integration branch, to review merged work while the rest runs. |

```json
{ "replan": { "afterMerges": 5, "quietSeconds": 30 } }
```

### Planning

Every task in a plan declares its dependencies with a kind and a reason (`interface`, `data`,
`file` or `order`), a size (`xs` to `xl`), what it `provides` and `consumes`, the files to read
first and the tests that check it. After each pass the orchestrator measures the open plan with
unlimited workers: the critical path (in size units), the width (most tasks at once), the
parallelism (total work divided by the critical path) and the questionable edges. The run log
prints it, the plan revision records it, and the dashboard shows it on the Tasks view.

| Key | Default | Meaning |
| --- | --- | --- |
| `planning.critic` | `auto` | `auto`: a draft plan of three or more tasks whose parallelism is below 2x while some of its edges have no technical need gets one critic pass before it runs. The critic sees the draft, its shape and the questionable edges, justifies or removes each edge, and returns the plan to use (possibly unchanged). `off`: plans run as drafted. |
| `planning.criticModel` | the planner | The model for the critic pass: a profile name or `backend:model`. |
| `planning.timeoutMinutes` | `30` | A planner (or critic) agent still working after this long is stopped, and the attempt counts as failed (one retry, then the pass is retried after a backoff). Raise it for planners at high effort on large runs: a pass that times out is lost work. `octoswarm doctor` prints it. |
| `planning.feedbackHold` | `named` | What waits while a pass reads your feedback or answers. `named`: only ready tasks whose id the feedback or answers mention; every other task keeps starting, and a task the plan then cancels after it started is stopped. `all`: no task starts until the pass lands (the old behaviour). |

```json
{ "planning": { "critic": "auto", "criticModel": "codex:gpt-6-astra", "timeoutMinutes": 45 } }
```

Feedback you send while a pass runs is listed in `<run>/planner-late-feedback.md`, which the
planner reads just before it answers. Messages its plan already handles go in the plan's
`acknowledged` list and count as read by that pass; the rest are read by one follow-up pass,
however many messages arrived meanwhile.

### Opt-in run limits

None of these is set by default. When one is reached, the run stops starting work, gives running
agents `budget.stopGraceMinutes`, then stops them; `octoswarm resume` continues it.

| Key | Flag | Meaning |
| --- | --- | --- |
| `budget.maxCostUsd` | `--max-cost` | Spend, as reported or priced. |
| `budget.maxTokens` | `--max-tokens` | Total tokens. |
| `budget.maxWallMinutes` | `--max-hours` | Active wall time across sessions. |
| `budget.taskTimeoutMinutes` | | Per-task timeout. |
| `limits.maxAgents` | `--max-agents` | Planners and workers spawned. |
| `maxPlanRevisions` | | Planner passes. |
| `budget.stopGraceMinutes` | | Grace period after a graceful stop (default `10`). Also used by Ctrl-C. |

### Shared caches

Every task gets its own worktree, and nothing in git brings its installed dependencies along. Left
alone, each worker reinstalls them, or links them from another checkout (a link git does not
ignore can then be committed).

- **`caches.nodeModules`** (default `clone`): when Octoswarm creates a worktree, it seeds every
  missing `node_modules` (the root and workspace packages, down to 4 levels) from the integration
  worktree, or from the repository for the integration worktree itself. `clone` uses copy-on-write
  (APFS `cp -c`, `cp --reflink` on Btrfs or XFS), so it takes no disk until a file changes and the
  copies stay independent. Where the filesystem cannot clone (ext4), nothing is seeded and the log
  says so; set `copy` for a full copy instead. Seeding is skipped, with the reason in the run log
  (`dependencies_seeded`), unless all of these hold:
  - the lockfile and each `package.json` are identical in both checkouts;
  - the source's install record (`node_modules/.package-lock.json`, `.modules.yaml`,
    `.yarn-integrity` or `.yarn-state.yml`) is newer than its lockfile;
  - git ignores `node_modules` in the new worktree.

  An existing `node_modules` is never replaced. A branch that changes the lockfile installs for
  itself as usual. `off` disables seeding.
- **Package stores and browsers.** Agents keep your `HOME`, so the npm cache, the pnpm store, the
  Yarn cache and Playwright's browsers are already shared by every worktree and run. Octoswarm does
  not move them. To use another location for all agents and gates, set the usual variable in the
  repository's `.env` (for example `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` or
  `npm_config_cache=/srv/cache/npm`).
- **`caches.sandboxWritable`** (default `true`): Codex's `workspace-write` sandbox only lets an
  agent write its worktree. The existing cache directories above (from those variables, or their
  defaults) are added to its writable roots, so installs reuse them instead of failing or
  downloading again. Set `false` to keep the sandbox to the worktree and git directory.

On a toy repository (TypeScript, Vite, Vitest, ESLint, Playwright and React: 75 MB, 2,549 files,
macOS APFS), a new worktree got its dependencies in 0.4–0.5 s by clone and 0.7–1.1 s by copy, against
1.0–1.9 s for `npm ci` with a warm cache and 2.0–2.6 s with a cold one. The gain grows with the
dependency tree, and the worker no longer spends turns on setup.

### Pruning abandoned attempts

A long run piles up worktrees of attempts nothing will come back for. Octoswarm removes them while
the run goes on, without touching the event log: each removal appends `attempt_pruned` (with the
bytes freed), so replays and the dashboard know the worktree is gone.

An attempt is **abandoned** only when all of these hold; when in doubt, it is kept:

- its task failed or was cancelled (an interrupted attempt whose task is queued to resume is not);
- no later attempt of the task continues it (sessions, unread mail and claims carry over);
- nothing merged: no merge of its branch, no merge conflict the planner is asked to resolve with a
  follow-up, no managed child merged into its branch, and no managed child still working;
- it and its subagents hold no unexpired claim.

Before removing a worktree, git must agree: the branch's commits are in no other branch, and no
child's commits were merged into it. The task's uncommitted files are snapshotted to its WIP ref,
then everything is checked again against the latest state, since a task can be retried or accepted
in between. Only registered worktrees directly under the run's worktree root are removed (never the
repository, `_integration` or `_memory`); symlinks such as a linked `node_modules` are removed, not
followed, so shared caches are untouched.

The branch is kept for `branchRetentionDays`, so a retry or an `accept` recreates the worktree from
it (with the WIP snapshot); then the branch and WIP ref are deleted (`branch_pruned`).

**Merged tasks.** A task whose branch merged needs its worktree no more, but on a long run those
worktrees (with their build outputs, import caches and exports) fill the disk. With
`prune.merged: "remove"` (the default) the same passes remove them, once all of these hold:

- the task is done and its branch merged (or was already contained in its target);
- git agrees: the branch's tip and the worktree's checkout are both in the branch it merged into
  (the integration branch, or a managed agent's caller's branch);
- no managed child of the task can still merge into it (every child is done or cancelled).

A clean worktree is removed with plain `git worktree remove`. One with uncommitted or untracked
files (ignored files aside), which after a merge are mostly tool side effects such as rewritten
import or lock files, is snapshotted to the task's WIP ref first, as abandoned attempts are, then
removed, so nothing is lost. Each removal appends `attempt_pruned` with `reason: "merged"` (and
`wipSha` when there was a snapshot). The branch is kept for `branchRetentionDays` too, then deleted
with the WIP ref (`branch_pruned`, `reason: "merged"`) if git still finds it merged. `"clean"` keeps merged
worktrees for inspection but removes their gitignored files (`git clean -fdX`, once per task,
`worktree_cleaned`); tracked and untracked files stay. `"keep"` leaves them until the run ends
(see `cleanup`).

| Key | Default | Meaning |
| --- | --- | --- |
| `prune.enabled` | `true` | `false` (or `"prune": false`) turns pruning off, including `octoswarm prune`. |
| `prune.worktrees` | `auto` | `auto`: the orchestrator prunes every `intervalMinutes`, leaving tasks that settled within the last interval for the planner to retry or accept first. `manual`: only `octoswarm prune` does. |
| `prune.branchRetentionDays` | `3` | Days a pruned task's branch is kept before it is deleted. |
| `prune.intervalMinutes` | `10` | Time between the orchestrator's prune passes. A pass also starts at once when free disk space falls under its floor (see [disk space](resources.md#disk-space)). |
| `prune.merged` | `remove` | Worktrees of merged tasks: `remove` them, `clean` (keep them without their gitignored files) or `keep` them. |

`octoswarm prune [--run id] [--dry-run]` lists what qualifies (abandoned and merged) with sizes and
the total the run's worktrees use, then removes it. Against a running run it asks the orchestrator to prune (it holds
the run lock and owns the event log); otherwise it takes the lock itself. `--dry-run` only reads.

The dashboard's **Hide old attempts** option in the View menu (on by default) removes abandoned attempts, their
subagents and their messages from the graph and the message board. Mail an abandoned attempt sent
stays when anyone still shown received it; mail it was sent stays only if it read it. It also draws
every other task once, as its latest attempt (for a done task, the attempt that finished it): earlier
attempts, such as one interrupted by a crash and resumed, or a retry that superseded it, fold into
that node. What they spawned hangs off it, their messages and merges attach to it, and on the
message board their messages join its thread, labelled with the attempt they came from. The node's
side panel lists all attempts of the task. The header's Details count every attempt either way.
While it is on, the option says how many attempts it hides and folds.

### Context size

Every turn re-reads the agent's whole context, so a long-lived agent gets slower and dearer per
turn as it goes. Agent cards show the context each agent's latest turn read (`ctx 312k`; the
hover card and the tooltip add the peak), and `usage` events carry it as `contextTokens`. Only
Claude Code reports it per turn; Codex reports cumulative totals, so its cards show none.

The context itself is never capped by default; what one command can add to it is (see
`context.maxToolOutputTokens`). To act on the context size, set:

| Key | Default | Meaning |
| --- | --- | --- |
| `context.compactAtTokens` | unset | Compact, or start a fresh session, once an agent's context reaches this many tokens. At least `10000`. |
| `context.strategy` | `"native"` | `"native"`: the CLI's own compaction at that size (`CLAUDE_CODE_AUTO_COMPACT_WINDOW` for Claude Code, unless already set in the environment; `model_auto_compact_token_limit` for Codex); other backends get `"fresh"`. `"fresh"`: at the next boundary, a continuation or a retry that would resume the session, start a new session from the brief plus a handoff (the branch's commits, uncommitted changes and `HANDOFF.md` so far) instead. A `context_reset` event records it. |
| `context.maxToolOutputTokens` | `4000` | The most a shell command's output adds to an agent's context, roughly in tokens; longer output is truncated with a note saying so. Claude Code: `BASH_MAX_OUTPUT_LENGTH` at 4 characters per token (16000 by default), unless already set in the environment; it keeps the start of the output and says how many lines it dropped. Codex: `tool_output_token_limit`, which keeps the start and the end. Cursor and Gemini CLI have no setting for it. `0` leaves each CLI's own limit (Claude Code 30000 characters, Codex about 10000 tokens). At least `500`. Worker briefs tell agents to read files in ranges and tail logs either way. |
| `context.pollSeconds` | `240` | The longest worker briefs ask a tool call to take, so the prompt cache stays warm: longer commands go to the background and are checked on with one wait of up to this long per call. See [waiting](#waiting). At least `30`. |

The trade-off: compaction or a reset makes later turns cheaper and faster, but the agent loses
detail it had read, may re-read files, and the first turn after it writes a new cache. Native
compaction acts mid-turn and keeps the session; `fresh` acts only at boundaries and keeps
nothing but what is on disk, which is predictable and works on any backend that reports context
size. Below a few hundred thousand tokens, neither usually pays; the cheaper fix is handing
separable parts to `spawn`, which worker briefs already encourage.

### Artifacts

Screenshots, videos and reports agents produce show in their trace, in the agent's Media tab
and in the run's Gallery. Agents attach them with the `attach_artifact` coordination tool; an
image an agent opens, and a new file under the watch globs in a worker's worktree, are attached
automatically. Each file is copied once into `<run>/artifacts/` by content hash and recorded as
an `artifact` event; images get a thumbnail, and videos get a poster and, when the browser
cannot play the original (an AVI from Godot's Movie Maker, say), an MP4 or WebM copy made with
ffmpeg. The original is kept and can be downloaded. Screenshots a report links to are attached
with it.

| Key | Default | Meaning |
| --- | --- | --- |
| `artifacts.enabled` | `true` | `false` turns off the tool, the watcher and the store. `"artifacts": false` works too. |
| `artifacts.watch` | `["reports/**", "captures/**", "screenshots/**", "**/*.{png,jpg,jpeg,webp,gif,mp4,webm,avi,mkv,mov}"]` | Worktree globs whose new or changed files are attached. |
| `artifacts.ignore` | `.git`, `node_modules`, `.godot`, `.import`, `assets`, `addons`, `dist`, `build`, `.octoswarm`, `*.import` | Globs never attached automatically. |
| `artifacts.transcode` | `"auto"` | `"off"` keeps videos as recorded (no poster, no playable copy). Without ffmpeg on `PATH` (or `OCTOSWARM_FFMPEG`), videos the browser cannot play are offered as downloads. |

There is no size cap. Outside the worktree only images and videos are accepted; files that look
like credentials (`.env*`, keys) never are, and files over 2 GB that are not an image, video or
report are not copied.

### Machine resources

The run watches the memory, memory pressure and process limits it lives under (its cgroup on
Linux, else the host), and free space on the disks it writes to. Near them it queues new tasks and
spawns instead of starting them, and heavy commands wait; running agents are never stopped, but a
runaway heavy command or tool is. See [machine resources](resources.md) and
[runaway processes](resources.md#runaway-processes).

| Key | Default | Meaning |
| --- | --- | --- |
| `resources.enabled` | `true` | `false` (or `"resources": false`) turns off the monitor, admission, heavy-command slots and the `headroom` tool. |
| `resources.sampleSeconds` | `5` | How often the limits are read. |
| `resources.softPercent` | `80` | Memory used (the working set: page cache, active or inactive, excluded) at which new tasks and spawns queue. |
| `resources.hardPercent` | `90` | Memory used at which, while tasks stall on memory, heavy commands wait too and the heaviest agents are asked to ease off. Without stalls this happens halfway from here to 100%. |
| `resources.resumePercent` | `72` | Memory used below which queued work starts again. Must be below `softPercent`. |
| `resources.memoryPressure` | `20` | Memory PSI `some avg10` (percent stalled) that counts as soft. |
| `resources.memoryPressureFull` | `10` | Memory PSI `full avg10` that counts as hard. |
| `resources.processSoftPercent` | `80` | Processes against the pids limit that count as soft. |
| `resources.processHardPercent` | `90` | Processes against the pids limit that count as hard. |
| `resources.heavy.enabled` | `true` | `false` (or `"heavy": false`) turns off the shims and slots. |
| `resources.heavy.commands` | `["blender", "godot", "godot4", "ffmpeg"]` | Executables shimmed on agents' `PATH`; names not found on `PATH` are skipped. |
| `resources.heavy.gates` | `true` | Command gates take a heavy slot too. Promotion, integration and completion checks go first, ahead of agents' heavy commands, and start whenever their own estimate fits under the soft mark (see [heavy commands](resources.md#heavy-commands)). Merge checks follow in the run's priority order (prioritized tasks' checks first, lowest place first), then in arrival order. |
| `resources.heavy.maxGates` | `"auto"` | Most command gates holding a slot at once. `"auto"`: starts at `minGates` and moves one check per `gateStepSeconds`, up while checks wait, pressure is ok and the 1-minute load is under `gateCpuPercent` of the cores, down toward `minGates` while the load is over it. A number: that fixed limit; `0`: no limit. A check that has to wait does not hold up agents' heavy commands queued behind it. Read again when the config file changes, without a restart. |
| `resources.heavy.minGates` | a quarter of the CPU cores, at least 2 | Floor of the `"auto"` limit. Checks import, build and test with every core they get, so a resume that re-gates fifty tasks at once would make them all crawl without a limit. Set explicitly, it is also a guarantee: that many checks (within `maxGates`) start whenever the working set plus a check's own estimate fits under the soft mark, whatever other heavy commands are still expected to grow into. Reloaded live. |
| `resources.heavy.gateCpuPercent` | `85` | The `"auto"` limit grows only while the 1-minute load average is under this percent of the machine's cores. Reloaded live. |
| `resources.heavy.starvedGateMinutes` | `10` | After a promotion, integration or completion check has waited this many minutes with memory in use plus its estimate over the soft mark, new agent heavy commands wait until it starts (running ones keep going), with a `promotion_starved` event. `0`: never. Read at run start. |
| `resources.heavy.gateStepSeconds` | `60` | Seconds between two steps of the `"auto"` limit; the load average trails checks that just started. Reloaded live. |
| `resources.heavy.defaultEstimateMB` | `2048` | Expected peak of a command before one of its runs was measured, and of a command gate whose command changed. Afterwards the estimate is the 80th percentile of its last 6 peaks. |
| `resources.heavy.notifyHeaviest` | `5` | Agents with the largest process trees messaged at the hard mark; `0` sends none. |
| `resources.heavy.maxWaitSeconds` | `200` | How long a shimmed command waits for a slot before it gives up with exit code 75 and a `queued:` line (its place in line, an estimate, how to retry), so a blocked tool call returns inside the prompt cache's 5 minutes. Its place is kept for 10 minutes (or three waits, if longer) and a rerun of the same command from the same directory resumes it. `0`: wait as long as it takes. Agents can set `OCTOSWARM_HEAVY_MAX_WAIT` per command (`0` for one started in the background). Command gates are not affected. |
| `resources.heavy.maxCommandGB` | `"auto"` | Most memory an agent's heavy command may use, processes and attributed containers together, before it is stopped as a runaway. `"auto"`: an eighth of the memory limit, or half of it up to 8 GB on small machines, whichever is larger (8 GB on 16–64 GB, 27 GB on 214 GB). `0`: no limit. |
| `resources.heavy.maxCommandMinutes` | `"auto"` | Longest an agent's heavy command may run. `"auto"`: five times its typical run, at least 30 minutes; 120 before one run finished. `0`: no limit. |
| `resources.reaper.enabled` | `true` | `false` (or `"reaper": false`) stops watching running heavy commands and agent tools for runaways. Off with `resources`. |
| `resources.reaper.estimateFactor` | `2` | Under severe pressure, a heavy command using more than this many times its learned estimate (at least 1 GB) is a runaway; the largest goes first, one per check. |
| `resources.reaper.maxAgentGB` | `"auto"` | Most memory one agent's processes and attributed containers may use together; past it, its largest tool is stopped (never the agent's CLI). `"auto"`: 1.5 times the heavy command limit. `0`: no limit. |
| `resources.reaper.hungMinutes` | `10` | A heavy command with no CPU progress (under 1% of a core) for this long while memory is under pressure is stopped; so is an agent's tool that is also in uninterruptible sleep the whole time. `0`: off. |
| `resources.reaper.pressureGraceMinutes` | `2` | How long the working set must stay at `memory.high` (95% of it), or memory at the hard level, before pressure counts as severe. |
| `resources.reaper.maxRepeats` | `2` | Times the same heavy command (same task, directory and arguments) may be stopped as a runaway before its shim refuses to start it again (exit 77) until it changes or one run ends on its own. The count covers the task's later attempts and survives a resume; the agent is told what to change and the planner hears once with the peak memory (see [repeated runaways](resources.md#repeated-runaways)). `0`: never refuse. |
| `resources.admission.fit` | `true` | A second and later agent starts only while it fits by measured footprints: the working set, plus what running agents typically grow into, plus one typical agent's peak (agents' processes and containers, without their heavy commands) stays under the soft mark. `false`: only the pressure level decides. |
| `resources.admission.adaptive` | `true` | While runaways keep being stopped under memory pressure (`reapsPerHour`) or the kernel kills for memory, the worker limit steps down to three quarters of the agents running (`concurrency_adjusted`); runaways stopped with no memory pressure (timeouts, one command over its own limit) do not count. Once memory is under `resumePercent` with no runaway under pressure for 30 minutes, the limit doubles each step until it no longer binds. Turning it off drops a limit it set. `"admission": false` turns off both. |
| `resources.admission.reapsPerHour` | `6` | Runaway stops per hour (over the last 30 minutes) that lower the worker limit. |
| `resources.admission.minAgents` | `2` | The adaptive limit never goes below this. |
| `resources.admission.stepMinutes` | `10` | Least time between two adaptive steps. |
| `resources.disk.enabled` | `true` | `false` (or `"disk": false`) stops watching free disk space. |
| `resources.disk.minFreeGB` | `5` | The disk floor in GB. Under the floor (this or `minFreePercent`, whichever is larger) new tasks and spawns queue and heavy commands start one at a time; under half of it heavy commands and merge checks wait too. See [disk space](resources.md#disk-space). |
| `resources.disk.minFreePercent` | `2` | The disk floor as a percentage of each filesystem's size. |
| `resources.disk.paths` | `[]` | More paths to watch besides the repository, the worktrees and the run directory, for caches or exports on another filesystem. |

### Run health

Once a minute the run checks itself for conditions that leave it stuck or thrashing for hours
without anyone noticing. Each finding that opens, changes severity or clears is a `run_health`
event (`warn` at a detector's threshold, `critical` at twice it; a finding clears after 10 minutes
without its condition). Open findings head `octoswarm status` (a `health:` section, with the
fix-first hold, a lowered worker limit and the tasks with the most runaway stops), show on the
dashboard (a badge in the run header, and the Queue view), and go into every planning pass with
advice. A new critical finding also starts a planning pass, then critical ones at most every
`feedbackMinutes`. `0` turns a detector off.

| Key | Default | Meaning |
| --- | --- | --- |
| `health.enabled` | `true` | `false` (or `"health": false`) turns off the checks. |
| `health.mainStuckMinutes` | `120` | `main_stuck`: in queue mode, the base branch has not moved for this long while merges wait. |
| `health.redStreak` | `2` | `red_streak`: this many promotions (integration checks when gated) failed in a row. |
| `health.admissionPausedMinutes` | `30` | `admission_paused`: no new agent could start for 90% of this long. |
| `health.reapsPerHour` | `10` | `reap_rate`: runaway commands stopped in the last hour. |
| `health.repeatReaps` | `2` | `repeat_reaps`: the same command of a live task stopped this many times (within 2 hours). |
| `health.plannerFailures` | `2` | `planner_failing`: planning passes in a row failed or timed out. |
| `health.starvedMinutes` | `30` | `heavy_starved`: a promotion or merge checks waited this long for a heavy slot, a promotion ran over twice its usual time, or `heavyBacklog` heavy commands waited this long. |
| `health.heavyBacklog` | `16` | Heavy commands waiting that count as a backlog for `heavy_starved`. |
| `health.underutilizedMinutes` | `30` | `underutilized`: fewer workers than the threshold ran this long while work remained, memory was `ok`, admission and the disk floor did not hold agents back, heavy slots and gates were not starved, and more than 5% of the budget and some wall time were left. Busy stretches under 10 minutes do not reset the clock. Not while the run winds down (`finishWhenDone` with nothing pending), waits for the user, runs a completion check, runs solo, or ran no worker in the last day. The reason gives running vs capacity, the dependency funnel (pending tasks and the running tasks they wait on), free memory and load, and budget left with the last hour's burn (how long the budget lasts at that pace, or the pace the cap allows over the wall time left). |
| `health.underutilizedShare` | `0.25` | The threshold as a share of capacity: the worker limit, or the most workers that ran at once in the last day when that is lower. Above 0, at most 1. |
| `health.underutilizedAgents` | `4` | The threshold is at least this many workers, but never more than half of capacity. |
| `health.requestOpenHours` | `24` | `request_open`: a [resource request](coordination.md#resource-requests) of urgency `blocking` has waited this many hours for the human. Always a warning, never critical (no planning pass can provide it), so it is not escalated; `health.notify` with `minSeverity: "warn"` forwards it. |
| `health.feedbackMinutes` | `60` | Least time between two planner wake-ups for critical findings the planner already heard about. |
| `health.notify.command` | unset | Shell command run on each finding that qualifies, with the finding as JSON on stdin and `OCTOSWARM_HEALTH_ID`, `OCTOSWARM_HEALTH_SEVERITY`, `OCTOSWARM_HEALTH_REASON` and `OCTOSWARM_RUN_ID` set; killed after 30 s. |
| `health.notify.webhook` | unset | `http(s)` URL the finding is POSTed to as JSON. |
| `health.notify.minSeverity` | `"critical"` | `"warn"` or `"critical"`: the least severity that notifies. |
| `health.escalation.enabled` | `true` | `false` (or `"escalation": false`) turns off escalation passes. Never in solo runs. |
| `health.escalation.afterMinutes` | `45` | A critical finding open this long, counted from when its condition began (`since`), gets a dedicated escalation pass. |
| `health.escalation.repeatMinutes` | `60` | Time after a pass's answer (or missing answer) before the finding is escalated again, and how long `acknowledged` snoozes it. |
| `health.escalation.maxPasses` | `3` | Passes (not counting valid `acknowledged` answers) after which a finding that is still critical is marked as needing a human. At least 1. |

```json
{ "health": { "mainStuckMinutes": 90, "notify": { "command": "curl -s -d @- https://ntfy.sh/my-runs", "minSeverity": "warn" } } }
```

#### Escalation

A critical finding that stays open `escalation.afterMinutes` gets a planning pass of its own
(`health_escalated`), apart from the passes for mail and feedback. Its brief leads with the
finding: the detector and reason, its data (for `underutilized` the workers against capacity,
ready and pending tasks, the dependency funnel, free memory and the budget's pace; for
`red_streak` and `main_stuck` each failing test of the red check with its classification and the
task that owns it, or `NO OWNING TASK`), what resolving it takes, and the answer the plan must
give in its `health` field:

```json
{ "health": [{ "id": "underutilized", "action": "resolved", "plan": "split the QA wave off the capture task", "changes": ["added qa-visual-env", "unblocked playtest-*"] }] }
```

Octoswarm applies the plan, then checks each answer against it (`health_escalation_answered`, with
the check's result):

| Detector | `resolved` needs, after the plan is applied |
| --- | --- |
| `underutilized` | Ready plus running tasks at least where the finding clears (1.5 times its threshold, at most capacity). |
| `red_streak`, `main_stuck` | Every failing test of the red check that is not pre-existing named by a live task (in `fixes`, or anywhere in its brief, as for the red queue). |
| `admission_paused`, `heavy_starved`, `reap_rate` | Tasks cancelled, agents told to change course (`forward`), or `run.concurrency` set. |
| `repeat_reaps` | The task running the command cancelled, or rescoped with a `forward`. |
| `planner_failing` | Nothing more: the pass produced a plan. |

`resolved` with no plan changes never passes. `acknowledged` needs a reason in `plan` (what the run
waits on) and snoozes the finding for `repeatMinutes` without counting toward `maxPasses`. A
missing answer, a failed check or a failed pass is `health_escalation_unanswered`; the finding is
escalated again after `repeatMinutes`, as is one still critical after a `resolved` answer. After
`maxPasses` such passes the finding needs a human (`health_needs_human`): `status` and the
dashboard badge say so, it is not escalated again, and `health.notify` runs once more with
`needsHuman: true` in the JSON and `OCTOSWARM_HEALTH_NEEDS_HUMAN=1`. A finding that clears drops its
escalation. `octoswarm status` shows each finding's escalation state under it (`--json`:
`health.open[].escalation` and `health.needsHuman`).

### Messages to the human

Agents post to your inbox with the [`message_human`](coordination.md#messages-to-the-human) tool.

| Key | Default | Meaning |
| --- | --- | --- |
| `notify.human.maxPerHour` | `30` | Most messages the whole run posts in any hour; a post over it fails with a message telling the agent to fold it into a later one. `0`: no limit. |
| `notify.human.command` | unset | Shell command run for each message, with it as JSON on stdin (`runId`, `runTitle`, `messageId`, `agentId`, `taskId`, `kind`, `title`, `body`, `importance`, `links`, `ts`) and `OCTOSWARM_MESSAGE_ID`, `OCTOSWARM_MESSAGE_KIND`, `OCTOSWARM_MESSAGE_IMPORTANCE`, `OCTOSWARM_MESSAGE_TITLE` and `OCTOSWARM_RUN_ID` set; killed after 30 s. |
| `notify.human.webhook` | unset | `http(s)` URL each message is POSTed to as the same JSON. |

The command and webhook are off by default. Their values never appear in Octoswarm's logs, and
are replaced with `[REDACTED]` in the event log (for example in a tool result that printed the
config); failures are logged without them.

```json
{ "notify": { "human": { "maxPerHour": 0, "command": "curl -s -H 'Title: Octoswarm' -d @- https://ntfy.sh/my-runs" } } }
```

### Resource requests

Agents ask you for credentials, dataset access, compute, budget, tools, quota or actions with
[`request_resource`](coordination.md#resource-requests).

| Key | Default | Meaning |
| --- | --- | --- |
| `requests.secretsDir` | `.octoswarm/secrets` | Where secrets and other dropped files may go: every request's drop path must be inside it (relative paths are under the repository root). The default is kept out of git; a directory outside the repository (e.g. `/srv/secrets/my-project`, mode 700) is better on shared machines. Point agents at it with an [env var](#environment-variables) so their code reads files from there; its value is not redacted from the event log even when the variable's name looks secret (`PROJECT_SECRETS`), since it is a location, not a secret. |
| `requests.checkMinutes` | `5` | Each open request's `satisfiedWhen` checks run at most this often. |
| `requests.commandChecks` | `true` | Let `command` checks run (`sh -c`, as the orchestrator's user, in the integration worktree, with the gate environment, output discarded, 60 s limit). Turn it off when agents are sandboxed more tightly than the orchestrator. |
| `requests.cli` | `octoswarm` | How you run Octoswarm as the run's user, used in the commands each request shows, e.g. `sudo -n -u octo octoswarm`. No single quotes. |
| `requests.ssh` | unset | An ssh command that reaches this machine from your own, e.g. `ssh -i ~/.ssh/key me@host`. Each request then also shows a remote command that pipes a local file over ssh to `request fulfill --stdin`. |

```json
{ "requests": { "secretsDir": "/srv/secrets/brain", "cli": "sudo -n -u octo node /srv/octoswarm/app/dist/cli.js", "ssh": "ssh -i ~/.ssh/server.pem ubuntu@server" } }
```

### Ideas register

| Key | Default | Meaning |
| --- | --- | --- |
| `ideas.register` | unset | A repository path (e.g. `book/src/ideas.md`) where the run keeps a running register of hypotheses and ideas. When set, worker briefs ask agents to add or update entries as they read and analyse (the idea, its mechanism, prediction, evidence for and against, cheapest test, status: new, testing, supported, refuted, needs-lab), to test cheaply on data they can reach, to send lab-only ideas to the project's handoffs and to post strong new ones to the inbox; the planner brief asks it to schedule those tests and feed the best-supported ideas into the deliverables. Unset: not mentioned. |

```json
{ "ideas": { "register": "book/src/ideas.md" } }
```

### Leftover processes

When an attempt or a command gate ends, the processes it started are stopped, including tools
that detached into process groups of their own. See
[leftover processes](resources.md#leftover-processes).

| Key | Default | Meaning |
| --- | --- | --- |
| `processes.reapOnExit` | `true` | Stop what an attempt or gate command left running when it ends, and what an earlier session left when the run resumes. `"processes": false` turns it off. |
| `processes.graceSeconds` | `10` | Seconds between SIGTERM and SIGKILL (0 to 600). |
| `processes.docker` | `true` | Also `docker rm -f` containers the processes started by `--name` or labelled `octoswarm.run`/`octoswarm.owner`, and measure and stop them with runaways. Turns itself off for the run when docker is missing, denied or does not answer. |
| `processes.guardKills` | `true` | Put owner-scoped `pkill`/`killall` wrappers first on agents' `PATH`, so a broad pattern cannot kill running gates or other agents' processes. `"processes": false` leaves it on. See [kill guard](resources.md#leftover-processes) for what it does not cover. |

### Forked starts

Workers can start from a copy of an existing session, so their first request reads its prefix from
the provider's cache. [Forked starts](forking.md) has the measurements and the design.

| Key | Default | Meaning |
| --- | --- | --- |
| `fork.enabled` | `true` | Master switch for every kind of fork. |
| `fork.base` | `{ "claude-code": true }` | Backends whose workers fork a warm base session holding the shared part of the brief. `true` or `false` sets every backend listed. Backends whose forks miss the cache (Codex) are skipped. |
| `fork.retries` | `true` | A retry on the same backend and model continues the failed attempt's session (fork or resume) with a short retry brief. |
| `fork.baseMaxAgeMinutes` | `60` | Re-prime a base this old. |
| `spawn.forkDefault` | `false` | Fork managed agents from their caller's session when `spawn` does not pass `fork`. |

### Recovery

| Key | Default | Meaning |
| --- | --- | --- |
| `recovery.hungMinutes` | `20` | Stop and retry an agent with no output for this long. `0` disables. |
| `recovery.toolHungMinutes` | `120` | The same while one of the agent's tool calls (a test run, a build, `wait`) is still open, since a long foreground command is not silence. It is also the longest foreground command Claude Code may run (`BASH_MAX_TIMEOUT_MS`, unless you set it). `0`: never stop an agent while a tool call is open. |
| `recovery.resultGraceSeconds` | `60` | Stop an agent whose process is still alive this long after its final result (no background work left); the result counts as its outcome. `0` leaves it to `hungMinutes`. |
| `recovery.checkpointMinutes` | `5` | Snapshot running workers' uncommitted files to `refs/octoswarm/wip/<run>/<task>`. `0` disables. |
| `recovery.heartbeatSeconds` | `30` | How often the watchdog checks running agents. The `heartbeat` event is logged only when something changed, or every 5 minutes. |
| `recovery.retryBaseSeconds` | `10` | First retry delay; doubles per attempt. |
| `recovery.retryMaxSeconds` | `300` | Longest retry delay. |
| `recovery.push` | `false` | Push WIP refs and the run's integration and memory branches to `origin` (same as `--push`). |
| `recovery.keepWip` | `false` | Commit a restored WIP snapshot on the task branch instead of leaving it uncommitted. |
| `recovery.maxContinuations` | `2` | How many times a worker's session is resumed after it ends its turn too early (a subagent cut off, or a final message saying the work is unfinished). `0` disables. Handoff sync and check resumes use `handoff.maxSyncResumes` and `handoff.maxCheckResumes` instead. |

### Handoff

When a worker says it is done, Octoswarm can run a **pre-handoff** step before its attempt ends
and the task goes to gating. It commits any leftover work, optionally brings the task branch up to
date with the branch it merges into (the integration branch, or a managed agent's caller's branch),
then runs `handoff.checks` in the worktree. A sync conflict or a failed check resumes the same
session with a short message to fix it; only when sync and checks pass (or sync is given up) does
gating start. With `"sync": "off"` and no checks, behavior is unchanged.

On sync conflict, the merge or rebase stays open in the worktree. Union and derived merge rules
from the repository's shared git attributes apply the same way as at integration merge time. If
the worker resolves every file but does not finish the merge or rebase, Octoswarm completes it
(`git commit --no-edit` or `git rebase --continue`). When sync resumes are spent, the sync is
aborted and the branch gates as it was (it may still conflict at merge time).

`handoff.checks` use the same command syntax as `gates` (string, or object with `run`/`cmd`,
optional `name`, `paths`, `skipPaths`, `timeoutMinutes`, `shards`; see [Quality gates](#quality-gates)).
`has-commits` is not allowed. Path filters use the same diff as merge gates
(`git diff <merge-target>...HEAD`). Command checks take heavy slots when
`resources.heavy.gates` is on. A check that passed on a tree is not run again by a merge gate with
the same command on that tree (see **Reuse.** under Quality gates). After check resumes are spent,
the attempt fails like a failed merge gate (retry and escalation as usual).

Put fast per-branch commands here (typecheck, lint, export check); keep heavy suites in `gates` and
test tiers.

| Key | Default | Meaning |
| --- | --- | --- |
| `handoff.sync` | `"merge"` | How the merge target's head is brought into the task branch before gating: `"merge"` (merge commit), `"rebase"`, or `"off"`. |
| `handoff.checks` | `[]` | Command gates run in the task worktree after sync, before gating. Same object form as `gates` (commands only). |
| `handoff.maxSyncResumes` | `2` | Sessions resumed so the worker can resolve sync conflicts and finish the merge or rebase. When spent, sync is aborted and gating proceeds on the branch as it was. `0` disables resumes (first conflict gives up immediately). |
| `handoff.maxCheckResumes` | `2` | Sessions resumed after a failed handoff check. When spent, the attempt fails like a failed merge gate. `0` disables. |

```json
{
  "handoff": {
    "sync": "merge",
    "checks": [
      "pnpm run typecheck",
      { "name": "lint", "cmd": "pnpm run lint", "paths": ["src/**", "package.json"] }
    ],
    "maxSyncResumes": 2,
    "maxCheckResumes": 2
  }
}
```

Resumes log as `continuation_requested` with reason `handoff_sync` or `handoff_check`. Sync and
each check log `handoff_sync_result` and `handoff_check_result`.

### Waiting

A worker's prompt cache expires after 5 minutes without a turn. The next turn then rewrites the
whole context, at 1.25x the input price; while the cache is warm, each turn reads it at 0.1x. A
worker that sleeps 5 to 60 minutes between checks pays a rewrite on every check, and one that polls
every few seconds pays a read on every poll. A tool call that blocks for more than 5 minutes (a
long build, a heavy command waiting for memory) costs a rewrite when it returns.

- The worker brief says: keep every tool call under `context.pollSeconds` (240). Run commands that
  finish within that in the foreground; start longer ones in the background with their output in a
  log, then check on them with one foreground wait of up to that long per call (for example
  `timeout 240 sh -c 'while kill -0 <pid> 2>/dev/null; do sleep 10; done'; tail -n 30 <log>`).
  At 4-minute checks a wait costs about 0.1x context per check.
- Heavy commands give up after `resources.heavy.maxWaitSeconds` (200) with exit code 75, keeping
  their place in line, instead of blocking past the cache window; see
  [machine resources](resources.md#heavy-commands).
- The watchdog counts an open tool call as work, not silence, until `recovery.toolHungMinutes`.
- For Claude Code, the foreground Bash cap (10 minutes by default) is raised to the same limit, so
  a command that runs longer than expected is not cut off.
- `backends.claude-code.promptCacheTtl: "1h"` (`ENABLE_PROMPT_CACHING_1H`) keeps Claude Code's
  cache for an hour. Writes then cost 2x instead of 1.25x, so it is off by default; it pays for
  workers that keep waiting longer than 5 minutes between turns. With it, `context.pollSeconds`
  can go up to about 3000. Codex and Cursor have no such setting.
- Coordination `wait` calls already return within 240 seconds, inside the cache window.

There is no separate `wait_for(command | file | port)` tool. A foreground shell loop does the same
with any backend's shell, and a tool that blocked longer than 5 minutes would not keep the cache
warm either.

### Backends, catalog and pricing

| Key | Meaning |
| --- | --- |
| `backends.<id>.command` | Executable name or path for that backend. Without it, a CLI under `~/.octoswarm/tools` wins over `PATH`. See [executable overrides](backends.md#executable-overrides). |
| `backends.<id>.mcp` | `"isolated"` (default): agents see only the coordination server, the repository's MCP servers and `mcpAllow`. `"inherit"`: the CLI's global servers and plugins load too. See [MCP servers agents see](backends.md#mcp-servers-agents-see). |
| `backends.<id>.mcpAllow` | Names of global MCP servers to let through in isolated mode. |
| `backends.<id>.extraArgs` | Native CLI arguments added to every invocation. Keep the documented JSON output enabled. |
| `backends.claude-code.settingSources` | Claude Code `--setting-sources`, e.g. `project,local` to ignore user-level hooks and plugins. |
| `backends.claude-code.backgroundTasks` | `"foreground"` (default): background subagents and shells run in the foreground so they finish inside the turn. `"wait"`: keep them in the background and let `-p` wait without a ceiling. `"native"`: leave Claude Code's behaviour alone. See [backends](backends.md#capability-limits). |
| `backends.claude-code.promptCacheTtl` | Unset: the CLI's choice. `"1h"` keeps an agent's prompt cache through gaps of up to an hour (cache writes cost 2x input instead of 1.25x); `"5m"` forces the short cache. See [Waiting](#waiting). |
| `backends.codex.sandbox` | `"bypass"`: run Codex without its bubblewrap sandbox. See [security](security.md#the-codex-sandbox-bypass). |
| `backends.cursor.sandbox` | Unset: workers use `--force`. `"enabled"`: shell commands run in Cursor's sandbox (writes limited to the worktree and git directory). `"bypass"`: `--force --sandbox disabled`. See the [Cursor guide](cursor.md#sandbox-setting). |
| `backends.cursor.tokenRatePerMTok` | The Cursor Token Rate in dollars per million tokens, added to every token (input, cached, output) of a third-party model run through Cursor: `0.25` on Teams and Enterprise plans. Unset: `0`, as on individual plans. Composer and Grok are exempt. See the [Cursor guide](cursor.md#cost). |
| `catalog.discover` | Backends to look for (default: all five). |
| `catalog.models` | Extra models to probe per backend, e.g. `{ "gemini-cli": ["<model>"] }`. Cursor probes `composer-2.5` and `claude-opus-5-5-high` by default; Gemini CLI and OpenCode have no built-in model list. |
| `catalog.probeCacheHours` | Reuse a successful probe for this long (default `12`, `0` disables). The cache lives in `~/.octoswarm/probe-cache.json`. |
| `catalog.plannerPreference` | Planner bootstrap order, as `backend:model` strings. |
| `pricing.<model>` | `{ "inputPerMTok", "outputPerMTok", "cachedInputPerMTok", "cacheWritePerMTok", "cacheWrite1hPerMTok" }` in dollars per million tokens, for backends that report tokens but not cost. Cache writes default to the input price, 1-hour writes to the cache-write price. Built in, at the providers' Standard-tier list prices of 2026-10-18, for `gpt-6-astra`, `gpt-6-sol`, `gpt-6.1-sol`, `gpt-6-luna`, `gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `gemini-3.7-flash`, `gemini-3.8-flash`, and Cursor's `composer-2.5`, `grok-4.7` and `cursor-grok-4.6` with their `-fast` tiers (cursor.com/docs/models); a Cursor variant id uses its base model's price (`claude-opus-5-5-high-fast` -> `claude-opus-5-5`), or the base's `-fast` entry when there is one (`grok-4.7-high-fast` -> `grok-4.7-fast`). Tokens with no price show as "n/a", never $0. |
| `env.file` | Env file to load keys from (default `<repo>/.env`). |
| `env.aliases` | Copy one variable into another when the target is unset. Defaults map `ANTHROPIC_KEY` to `ANTHROPIC_API_KEY` and `OPENAI_KEY` to `OPENAI_API_KEY` and `CODEX_API_KEY`, and `CURSOR_KEY` to `CURSOR_API_KEY`. |
| `env.inherit`, `env.passthrough`, `env.vars`, `env.agents`, `env.gates` | Variables for agent CLIs and gates. See [Agent environment](#agent-environment). |
| `backends.<id>.env`, `backends.<id>.passthrough` | Variables for every agent on that backend, and for its version check, model listing and probes. |

### Agent environment

Agent CLIs and gate commands get Octoswarm's environment: the host environment, the env file
(`env.file`, default `<repo>/.env`) for names the host does not set, and `env.aliases`. These keys
add, override or remove variables per scope:

| Key | Meaning |
| --- | --- |
| `env.vars` | `{ "NAME": "value" }` for every agent CLI and gate. A value of `null` removes the variable. |
| `env.agents.<kind>.vars` | For one kind of agent: `planner`, `critic` (the plan critic) or `worker` (task workers, including merge-conflict and managed agents). |
| `env.gates.vars` | For gate commands only: merge, integration, completion and handoff gates, and conflict regeneration. Backend and role scopes do not apply to gates. |
| `backends.<id>.env` | For agents on that backend, e.g. `backends.codex.env`. |
| `roles.<name>.env` | For agents running that role profile: `planner`, `worker`, a pool profile or the critic's `planning.criticModel` profile. A task's workers use the task's profile. |
| `env.inherit` | `true` (default): agents and gates get the whole host environment. `false`: only a baseline (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`/`LC_*`, `TZ`, temp dirs, `XDG_*`, `SSH_AUTH_SOCK`, CA-certificate and proxy variables), the env file, aliases, and what a `passthrough` list names. |
| `env.passthrough`, `env.agents.<kind>.passthrough`, `env.gates.passthrough`, `backends.<id>.passthrough`, `roles.<name>.passthrough` | Host variable names to forward with `env.inherit: false`, in that scope. `*` matches any run of letters, digits and `_`, e.g. `AWS_*`. |

Later scopes win, so the order from weakest to strongest is:

1. the host environment (all of it, or the baseline plus `passthrough` with `env.inherit: false`)
2. the env file, for names the host does not set, then `env.aliases`
3. `env.vars`
4. `backends.<id>.env`
5. `env.agents.<kind>.vars`, or `env.gates.vars` for gates
6. `roles.<name>.env`
7. Octoswarm's own variables (`OCTOSWARM_*`, the shim directory on `PATH`) and what each backend
   adapter sets for its CLI

The host environment beats the env file because the default env file is the target repository's
`.env`, which belongs to the project rather than to the person running Octoswarm. Put a value in
`env.vars` to override both.

Values are plain strings. `${NAME}` is replaced by `NAME` from the host environment, env file or
aliases (not from other configured values), `${NAME:-fallback}` uses `fallback` when `NAME` is
unset, and `$$` is a literal `$`. A run refuses to start when a reference is unset and has no
fallback; write `${NAME:-}` to allow an empty value. Keep secrets in `.env` or the host
environment and reference them by name, so the config file holds no secret:

```json
{
  "env": {
    "vars": { "GITHUB_TOKEN": "${GH_PAT}", "NODE_ENV": "test", "PATH": "/opt/tools/bin:${PATH}" },
    "agents": {
      "planner": { "vars": { "GITHUB_TOKEN": null } },
      "worker": { "vars": { "NPM_TOKEN": "${NPM_TOKEN}" } }
    },
    "gates": { "vars": { "CI": "1" } }
  },
  "backends": {
    "codex": { "env": { "OPENAI_BASE_URL": "https://llm-proxy.internal/v1" } }
  },
  "roles": {
    "fast": { "backend": "codex", "model": "gpt-6-luna", "env": { "CODEX_REASONING": "low" } }
  }
}
```

Names must match `[A-Za-z_][A-Za-z0-9_]*`. `OCTOSWARM_*` names are Octoswarm's own and are
rejected at config load in every scope, including `env.aliases` targets.

`octoswarm env [--role <name>] [--backend <id>] [--show-values]` prints what each agent kind and
the gates would get from the config, with the scope each variable comes from. Values are masked
unless `--show-values` is given. `--role` takes `planner`, `critic`, `gates` or a role profile
name; `--backend` replaces the backend of the agents shown. `octoswarm doctor` lists the
configured names.

Env settings are read when a run starts or resumes. A running run does not pick up changes: stop
it, edit the config or `.env`, and `octoswarm resume` it; agents started after the resume get the
new environment. A run started from the dashboard resumes with the config copy in
`.octoswarm/launches/<id>/config.json`, so edit that file or pass `--config` to `resume`.

## Command-line flags

Run `octoswarm --help` for the full list. The flags for `run` and `resume`:

| Flag | Meaning |
| --- | --- |
| `--repo <dir>` | Repository (default: current directory). |
| `--config <file>` | Config file. |
| `--title <text>` | Short title for the run. |
| `--planner <backend:model>` | Planner. |
| `--worker <backend:model>` | Default worker. |
| `--workers <list>` | Worker pool, e.g. `claude-code:claude-opus-5-5,codex:gpt-6-astra`. The planner picks one per task; the first is the default. |
| `--escalation <list>` | Models a failed task is retried on, weakest first (see [Escalation](#escalation)). |
| `--solo` | One worker on the whole goal, no planner. |
| `--subagents <policy>` | `off`, `allowed` or `encouraged`. |
| `--concurrency <n>` | Hard cap on workers at once. Without this flag or a user-chosen limit in the goal, planner-set `run.concurrency` does not bind (see `concurrency` above). |
| `--max-depth <n>` | Flag subagent nesting deeper than `n`; `0` disables subagents. |
| `--max-agents`, `--max-cost`, `--max-hours`, `--max-tokens` | Opt-in run limits (see above). |
| `--wait-for-user` | Wait for your answers instead of taking recommended defaults. |
| `--no-land` | Keep the result on the integration branch. |
| `--keep-worktrees` | Keep worktrees after a completed run. |
| `--push` | Push WIP checkpoints and the run's branches to `origin`. |
| `--env-file <file>` | Load keys from this file (default `<repo>/.env`). |
| `--no-preflight` | Skip the model probe before planning. |
| `--gate <cmd>` | Add a merge gate for this run (repeatable). |
| `--completion-gate <cmd>` | Add a completion gate for this run (repeatable). |

`octoswarm init [--force]` writes `.octoswarm/config.json` with suggested gates (see
[Quality gates](#quality-gates)).
| `--claude-bin`, `--codex-bin`, `--cursor-bin`, `--gemini-bin`, `--opencode-bin` | Backend executables. |

Tracker flags, for `run`, `resume`, `ui`, `serve` and `replay`:

| Flag | Meaning |
| --- | --- |
| `--port <n>` | Port (default 4317; 4318 for `serve`). |
| `--host <addr>` | Interface to bind (default `127.0.0.1`). See [security](security.md#the-tracker-and-dashboard). |
| `--read-only` | Never accept answers from the browser. |
| `--open` | Open the tracker in a browser. |
| `--no-ui` | Run without a tracker (`run`, `resume`). |
| `--close-ui` | Stop the tracker when the run ends (`run`, `resume`). |

`serve` also takes `--root <dir>` (repeatable), `--name <host>`, `--no-registry` and
`--include-loops`; see [dashboard](dashboard.md#projects-dashboard).

## Environment variables

| Variable | Meaning |
| --- | --- |
| `OCTOSWARM_CLAUDE_BIN`, `OCTOSWARM_CODEX_BIN`, `OCTOSWARM_CURSOR_BIN`, `OCTOSWARM_GEMINI_BIN`, `OCTOSWARM_OPENCODE_BIN` | Backend executables. A leading `~` expands to `HOME`. |
| `OCTOSWARM_CODEX_SANDBOX` | `bypass` sets `backends.codex.sandbox` without a config file. The `full` Docker image sets it. |
| `OCTOSWARM_HOST` | Default for `--host`. |
| `OCTOSWARM_PORT` | Default for `--port` (all tracker commands). |
| `OCTOSWARM_READ_ONLY` | `1` makes every tracker read-only, like `--read-only`. |
| `OCTOSWARM_HOME` | Where the projects registry and probe cache live (default `~/.octoswarm`). |
| `OCTOSWARM_LOG_LEVEL` | `debug`, `info` (default), `warn` or `error`. |
| `OCTOSWARM_LOG_FORMAT` | `json` for JSON log lines on stderr. |

API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `GEMINI_API_KEY`,
`CURSOR_API_KEY`, ...) are read from the environment and the env file and passed to the agent
CLIs. See [security](security.md#keys) and [Agent environment](#agent-environment).

## Prompt templates

The planner and worker instructions are Markdown files shipped in `prompts/`.

```sh
octoswarm prompts           # which templates are in use
octoswarm prompts --init    # copy the defaults to .octoswarm/prompts/ to edit
```

Edited copies in `.octoswarm/prompts/` replace the defaults for that repository. The output
contracts the orchestrator parses (the plan JSON, `HANDOFF.md`, `BLOCKED.md`) are appended in
code, so edits cannot break parsing.
