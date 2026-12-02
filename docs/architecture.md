# Architecture

Octoswarm is a thin harness. It owns four things: the plan, the git branches, the shared memory
and the event log. Everything else, including how an agent reads code, edits files, runs tests
or spawns its own subagents, is left to the agent's native CLI.

```
octoswarm run "<goal>"
  orchestrator (plan in code, src/orchestrator)
    planner      fresh agent per revision, read-only, returns a JSON plan
    worker x N   fresh agent per task, own worktree + branch, writes HANDOFF.md or BLOCKED.md
      subagents  whatever the backend spawns natively; captured from its stream
  integration branch  octoswarm/<runId>/integration (merges, lands on the starting branch)
  memory branch       octoswarm/<runId>/memory (orphan; memory commits = checkpoints)
  event log           .octoswarm/runs/<runId>/events.jsonl (source of truth)
  tracker UI          localhost, SSE tail of the event log, live or replay
```

## Source layout

| Path | Responsibility |
| --- | --- |
| `src/events/` | Event schema (`types.ts`), append-only JSONL log, OTLP export |
| `src/state/` | Task state machine, shared reducer (`run-state.ts`, also used by the UI), run directory, manifest and lock |
| `src/plan/` | DAG helpers (cycles, ready set, topological order), planner output parser and validator |
| `src/memory/` | File-based project memory, handoff parser, memory selection for briefs |
| `src/agents/` | Adapter interface, process runner, Claude Code / Codex / Cursor / Gemini CLI / OpenCode stream parsers |
| `src/git/` | Worktrees, commits, three-dot diff stats, one-at-a-time `--no-ff` merges |
| `src/gates/` | Pluggable gates (`has-commits` default, optional `command`); `completionGates` reuse them on the integration branch |
| `src/orchestrator/` | Briefs, planning, agent runner, integration, main loop with budgets and resume |
| `src/server/` | Tracker server (run list, SSE event stream, answer endpoint, static UI), loopback by default |
| `src/projects/` | Projects dashboard (`serve`): registry, discovery, run summaries, loop folders, resource sampling |
| `src/answers/` | Answer inbox shared by `octoswarm answer` and the tracker, blocker reports |
| `src/coordination/` | Per-run coordinator: mail, leases, MCP server and stdio bridge |
| `src/orchestrator/recovery.ts` | Orphan stop, session continuation, continuation notes, watchdog (heartbeats, hung agents, WIP checkpoints) |
| `src/cli.ts` | `run`, `resume`, `ui`, `serve`, `projects`, `replay`, `runs`, `status`, `blockers`, `answer`, `result`, `clean`, `export-otel`, `doctor`, `prompts` |
| `ui/` | React + xyflow + dagre tracker (agent graph, task DAG, timeline, memory, side panel, replay) |

## Event schema

A run is one append-only JSONL file. Every record has `seq` (monotonic, 1-based) and `ts`
(ISO-8601) plus a `type` and typed fields (`src/events/types.ts`). There is no separate state
database: the orchestrator folds the log to resume, and the browser folds the same log with the
same reducer (`foldEvents` in `src/state/run-state.ts`) to render live state or any replay
position.

| Type | Meaning | Key fields |
| --- | --- | --- |
| `run_started` / `run_resumed` / `run_finished` | Run lifecycle | goal, base sha, integration branch, budgets; interrupted agents and requeued tasks; final status and reason |
| `agent_spawned` | A node in the agent tree | `agentId`, `parentId`, role, backend, model, title, task, brief and brief hash, native id, worktree, branch |
| `agent_status` / `agent_activity` | Status changes and the one-line "what is it doing now" | status, activity, reason |
| `agent_progress` | A long response still streaming: once a phase has lasted 5 s, then at most every 10 s (5 s for planners) while output keeps arriving. Optional; older readers ignore it | phase (`thinking`, `writing`, `tool`), tool, since, last output, output tokens so far (estimated from streamed text where the CLI reports none) |
| `message` | Transcript text | role, text (clipped) |
| `tool_call` / `tool_result` | Tool spans | `callId`, tool name, summarized input, touched files, ok, output (clipped) |
| `usage` | Token and cost deltas | input, output and cached tokens, `costUsd`, `rolledUp` when already counted in an ancestor |
| `agent_finished` | Agent closed | status, summary, duration |
| `task_created` / `task_status` | Frozen task specs and their state machine | spec; status, agent, reason, attempt |
| `plan_revised` | A planner revision was applied, atomically | revision, trigger, the new task specs, added, cancelled, unblocked, `goalComplete`, the plan's `shape`, `critic` and `briefs`; `base` (log seq and integration sha when the prompt was written), `reconciled` (edits skipped or changed because the table moved), `stopping` (running tasks cancelled because they started after that snapshot) |
| `memory_read` / `memory_write` | What an agent was given, what was recorded | slices (source, kind, chars); kind, file, text |
| `handoff` / `blocked` | Worker return channel | HANDOFF.md or BLOCKED.md content; blocker reason |
| `handoff_sync_result` / `handoff_check_result` | Pre-handoff | sync mode, base branch and sha, outcome (`up_to_date`, `merged`, `rebased`, `conflict`, `unresolved`, `error`), conflict files, round; check gate, passed, detail, tree, reused, skipped, round |
| `gate_result` / `files_changed` / `merge` | Integration | gate, passed, detail, the checked tree and whether an earlier pass on it was reused; commits and diffstat; merged sha or conflict files |
| `tests_selected` / `completion_gate` | Test selection and final checks | the affected-test commands chosen from a branch's changed files and the files no mapping covers; final checks on the integration branch, `afterMerges` when run between merges |
| `checkpoint` / `budget` | Durability and limits | integration and memory sha and label; kind, used, limit, exhausted |
| `agent_process` / `agent_session` | What resume needs to stop or continue an agent | pid and command; backend session id, `resumedFrom` |
| `heartbeat` / `agent_hung` | Liveness | running count and the quietest agent's idle seconds, logged when either changes or every 5 minutes; the agent stopped for silence (shown as failed, not cancelled) |
| `leftovers_committed` | Integration | files the worker left uncommitted and the orchestrator committed; new symlinks left out; tracked files left empty by a cut-short write restored from `HEAD` (`truncated`) |
| `wip_checkpoint` | Uncommitted work saved outside every branch | task, ref sha, pushed |
| `git_locks_removed` / `bookkeeping_failed` | [Stale git locks](troubleshooting.md#stale-git-locks) | lock files a killed git process left, removed at startup or after a resume's orphan sweep, and those kept because a live git process may hold them; a memory commit (label, failures in a row, retry delay) or a leftovers commit (task) that failed without failing the run |
| `usage_estimate` | Live cost for backends that report usage at turn end | estimated usage and cost, replaced by the next `usage` |
| `resource_status` / `resource_admission` / `resource_oom_kill` | [Machine resources](resources.md) | memory used and limit, pressure, CPU, processes, running and queued work, heavy commands; level changes and whether admission is paused; new OOM kills and the processes or agent they hit |
| `process_reaped` | [Runaway processes](resources.md#runaway-processes) | a running heavy command or agent tool stopped as a runaway: owner, agent, task, name, reason (`memory`, `estimate`, `timeout`, `hung`), memory used and the limit, how long it ran, pressure, what the agent was told, processes, survivors and containers stopped |
| `processes_reaped` | [Leftover processes](resources.md#leftover-processes) | what an attempt, gate command or earlier session left running and was stopped: count, how many needed SIGKILL, heaviest, memory held, containers removed, heavy slots released |

Agent ids are stable and readable: `orchestrator`, `planner-<revision>`, `<taskId>-a<attempt>`,
and nested subagents `<parentId>/<native id suffix>`, so the tree can be rebuilt from ids alone.

### OpenTelemetry mapping

`octoswarm export-otel <run>` writes OTLP/JSON (or posts it with `--endpoint`):

- the run is a root span (`gen_ai.conversation.id` = run id);
- each agent is an `invoke_agent {title}` span parented to its spawner, with
  `gen_ai.agent.id`, `gen_ai.agent.name`, `gen_ai.provider.name` (anthropic, openai, cursor),
  `gen_ai.request.model`, and `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens`;
- each tool call is an `execute_tool {name}` span with `gen_ai.tool.name` and `gen_ai.tool.call.id`.

The GenAI semantic conventions are still in development status, so the mapping lives in one
module (`src/events/otel.ts`) and Octoswarm-specific data stays in the log, not in span names.

## Plan and task lifecycle

The planner returns JSON: a summary, new tasks, tasks to cancel, decisions, questions and
`goalComplete`. The orchestrator validates it (slug ids, no reuse of existing ids, known
dependencies, no cycles, known role profiles) and applies it as events. Task specs are frozen:
the planner revises the plan by adding or cancelling tasks, never by editing a running one. The
one exception is `unblock`, which drops dependency edges from a task that has not started.

Each task carries what its worker needs to start producing output: owned paths, the files to read
first, the interfaces it provides and consumes, acceptance criteria, the exact tests for its paths,
a size, and a kind and reason for every dependency. `src/plan/analysis.ts` measures a plan from
these (critical path in size units, width, parallelism, questionable edges) and how complete its
briefs are; the module is shared with the dashboard. A draft that runs close to one task at a time
while some of its edges have no technical need gets one critic pass (`planning.critic`) before it
is applied; `plan_revised` records the final `shape`, the draft's shape under `critic`, and the
new tasks' `briefs` quality.

```
pending -> queued -> running -> gating -> merging -> done
                       |  \        \          \
                       |   blocked  failed     failed (merge conflict -> in-session retry, then planner)
                       +-> queued (retry, max attempts)
```

The planner runs again when a task blocks, a merge conflicts, a task fails for good, a task merges
with caveats (salvaged), or every task has settled. It also runs on the user's feedback (at once),
and on agents' mail to the orchestrator and on new decisions for the user (debounced). It runs when workers could take more tasks but the pending ones wait only on edges with no
technical need (`replan.onUnderutilized`, debounced). With
`replan.afterMerges` set, it runs after every N merges (see
[configuration](configuration.md#replanning)). In a pass it can add, cancel, `unblock` or `prioritize` tasks,
`forward` messages to running agents, `accept` a failed or blocked task's branch as it is (gated
and merged without a retry), compact `decisions.md` (`compactDecisions`), or declare the goal
complete. An optional
revision limit (`maxPlanRevisions` in config, unset by default) bounds re-planning.

### Planning in the background

Planner passes run in the background while the main loop keeps working. Only one pass runs at a
time; triggers that arrive during a pass (failures, merges, mail, decisions, user feedback) wait
for the next pass, which starts as soon as the current one finishes. A failed pass keeps the same
retry/backoff (30 seconds doubling to five minutes), and pending feedback still triggers a retry.

While a pass runs, the orchestrator keeps starting ready tasks and finished attempts keep gating
and merging. When the pass is reading the user's feedback or answers, ready tasks wait for its plan;
gating and merging do not.

The planner reads a snapshot when its prompt is written: the last event sequence, the integration
commit sha, and each task's status. `plan_revised` records the first two as `base: { seq, sha }`.

When the pass returns, the orchestrator applies the plan inside the run's serial queue, between
merges, never in the middle of one, reconciled against the task table as it is now:

- **cancel** — applies to a task still pending, queued, blocked, or failed. A task that started
  running after the snapshot is stopped (attempt aborted, listed in `stopping`). A task already
  running at the snapshot, or gating, merging, or done, is left alone.
- **accept** — applies only to a task still failed or blocked (a task that merged meanwhile is not
  re-merged or re-queued).
- **unblock** — applies only to a task still pending or queued.
- **add** — a new task whose id was taken meanwhile (for example one the user asked to run as
  written) is dropped; dependencies on tasks that merged meanwhile are simply satisfied.

Each edit the table outran is recorded in `reconciled` (`taskId`, `edit`, `was`, `now`, `outcome`:
`skipped` or `stopped`) and logged. Orchestrator mail the running pass is already reading does not
start a second pass. On resume, a task a plan was stopping is cancelled instead of requeued.

## Workers, branches and merges

Each task gets a worktree at `.octoswarm/worktrees/<runId>/<taskId>` on branch
`octoswarm/<runId>/<taskId>`, created from the integration branch at the moment the task starts,
so it sees everything merged so far. Workers coordinate through the plan (dependencies), the code
that has been merged, and memory. They may also use the run's optional coordination server to
message each other and lease tasks or paths (see Coordination below).

A worker finishes by writing `HANDOFF.md` (summary, decisions, facts, notes, decisions needed,
next steps) or `BLOCKED.md` (what it tried, what it needs) and stopping. When `handoff.sync` is not
`off` or `handoff.checks` is non-empty, each time the worker says it is done the orchestrator runs
**pre-handoff** before the attempt ends: commit leftovers, merge or rebase the merge target
(integration branch, or a managed agent's caller's branch) into the task branch, then run
`handoff.checks` in the worktree. A conflict or failed check resumes the same session to fix it
(up to `handoff.maxSyncResumes` / `handoff.maxCheckResumes`); spent sync resumes abort the sync
and the branch gates as it was. Only then does the task enter gating. The worker brief tells agents
to include the latest merge target and pass their checks before saying done; the harness verifies
both.

The orchestrator commits any leftover work again at gating if needed (tracked edits and new files;
new symlinks such as a linked `node_modules` stay out, logged as `leftovers_committed`), runs the
gates, then merges branches one at a time with `--no-ff`. A conflict aborts the merge; by default
the task goes back to its own session to rebase and resolve (`merge.conflictRetries`) before the
planner is asked to add a merge task. See [Merging and conflicts](merging.md).

Completion is checked the same way. When the planner sets `goalComplete`, or sets `finishWhenDone`
and every task has merged, the orchestrator runs `completionGates` on the integration branch
(`completion_gate` events) before it logs `run_finished: completed`. A failure becomes a planner
trigger that includes the command's output. After 3 failures in a row, or when the planner cannot
run again, the run ends as failed. The planner brief lists the gates and tells it not to hand the
final completion check to a worker task. With no command or completion gate configured, the run
records warnings on `run_started`.

Integration runs beside the scheduling loop, so new tasks keep starting while others are gated.
Gates run in each task's own worktree, so several tasks' gates run at once. Merges and applying a
finished plan run through the same serial queue, one at a time; the planner reads its own checkout
(`_planner`), so neither gates nor ready tasks wait for it (see
[Planning in the background](#planning-in-the-background)). Unless `concurrency` is set in config
or flags, or the user asked for a limit in the goal (recorded as a user concurrency choice), every
task whose dependencies have merged may start at once; the resource governor still admits work
under memory, CPU and disk pressure. A concurrency number the planner chose by itself does not cap
workers.

## Memory

Memory is plain markdown under `memory/` on the run's own orphan branch,
`octoswarm/<runId>/memory`, checked out at `.octoswarm/worktrees/<runId>/_memory`. It is
versioned and survives any crash, but never enters the product branch. (Runs from before
this layout kept it in the integration branch; resume moves it.)

```
GOAL.md         the goal, written once
PLAN.md         rendered task table, regenerated on every plan or status change
decisions.md    append-only, "- [source] decision"
facts.md        gotchas, commands, conventions learned by workers
questions.md    decisions needed from the user, with options and a recommended default
notes.md        caveats, risks and FYIs; never shown as questions
progress.md     one line per merged task
handoffs/<task>.md  the full handoff or blocker note per task
```

Agents do not edit memory directly. The orchestrator collects it:

- the planner's `decisions`, `decisions_needed` and `notes` go into `decisions.md`,
  `questions.md` and `notes.md`;
- the sections of each worker's `HANDOFF.md` go into decisions, facts, notes, decisions
  needed, progress and `handoffs/<task>.md` when the task merges (blocker notes are recorded
  right away).

A decision needed is parsed from `- Q: …?` / `Options: A) … B) …` / `Recommended: A, because …`
and carried on the `memory_write` event as `decision`. Nothing blocks on it unless
wait-for-user is on: before each planner pass, `takeDefaults` records
`default taken: <question> -> A) …` in `decisions.md` (a `memory_write` with `defaultFor`),
drops it from `questions.md` and tells the planner. A later `user_answer` (with `option` when
the user picked one) reaches the planner as an override. Legacy `## Open questions` items are
classified when the run state is folded, so old runs need no migration: text ending in "?"
becomes a decision without options, anything else a note. Needs you counts blocked tasks plus
decisions that are neither answered nor defaulted.

Each brief gets a budgeted selection (`selectMemory`, `memoryBudgetChars`, default 24k chars).
The budget is a context size, not a spending cap: it bounds how much of the brief memory may
take. The sections are the goal, the plan, handoffs from the task's dependencies, facts,
decisions, notes, decisions waiting for the user, and one-paragraph summaries of other handoffs.
Each has a guaranteed share of the budget (goal 20%, plan 10%, dependency handoffs 25%, facts
10%, decisions 15%, the rest 5% each), and space a section does not need is passed to the others,
dependency handoffs and decisions first. A long goal or plan therefore cannot push decisions out
of the brief.

- The plan in a brief is compact (`briefPlan`): open tasks with their status and dependencies,
  then one line each for the finished and cancelled ones. `PLAN.md` keeps the full table.
- A list section that does not fit keeps its most recent entries (40% of its space), then the
  entries most related to the task: written by the task or a dependency, planner decisions
  (`plan rN`), naming the task, or sharing words with its title and objective. Kept entries stay
  in file order, followed by a "(N older or less related entries not shown)" line.
- Text cut to fit ends with a "[... N more chars not shown]" marker.

The selection is logged as `memory_read` slices, with `fullChars` and `omitted` on any slice that
was cut, and every write as `memory_write`. The UI therefore shows exactly what each agent was
given, what was cut ("cut: 3.6k of 26.5k") and what it added. A cut brief is also logged as a
warning. Each memory commit is a checkpoint on the memory branch.

This follows the pattern most tools converged on (CLAUDE.md, AGENTS.md, Anthropic's
progress-file guidance for long-running agents, Letta's labelled memory blocks): small, plain,
human-readable files that are injected rather than retrieved by an embedding search.

## Long-running runs and resume

- **Durable state.** Every event append is fsync'd before the orchestrator acts on it;
  the manifest and memory files are written atomically (temp file, fsync, rename). A line
  torn by a crash is truncated when the log is reopened; a failed append (disk full) is cut
  back at once and holds new work until the log takes writes again, and torn records in the
  middle of an older log are skipped by readers and rewritten away, with a backup, when the
  log is reopened (see [troubleshooting](troubleshooting.md#a-damaged-event-log)). A lock file with the
  orchestrator pid prevents two orchestrators on one run; a lock left by a dead pid is
  taken over. The CLI takes the lock before it binds the tracker port.
- **Plans apply atomically.** `plan_revised` carries the new task specs and the
  cancellations in one event, so a crash cannot leave half a plan.
- **Resume.** `octoswarm resume <run>` folds the log and then:
  1. stops agent process groups the dead orchestrator left behind (the logged pid must
     still run the logged command, so a reused pid is left alone);
  2. repairs worktrees: removes a stale `index.lock`, aborts a half-done merge, resets the
     integration worktree, keeps task worktrees' changes;
  3. logs `run_resumed`, marks running agents `interrupted` and requeues their tasks. When the
     log is folded, `run_resumed` clears the previous session's end time and finish reason and
     marks the orchestrator as running again, so replays and status views match the live run;
  4. re-gates and re-merges tasks whose worker finished but whose merge did not land
     (an already-merged branch is skipped, so merges are idempotent). These run in the
     background, as a finished attempt's integration does, so ready tasks start at once.
- **Retries continue, not restart.** A requeued task restores its last WIP snapshot.
  If the interrupted attempt ran on the same backend and model, its session is continued
  (`claude --resume`, `codex exec resume`); otherwise the new worker is briefed on the
  previous handoff, commits and uncommitted diff.
- **Salvage before retrying.** An attempt that ends early (stopped by the watchdog, timed out,
  failed or over its cost budget) but committed work and wrote a `HANDOFF.md` with a summary is
  not retried from scratch: it goes through the gates and merges, logged as `attempt_salvaged`.
  The task shows "merged with caveats" in the plan and a note in memory tells the planner to
  check what the handoff left unverified. If a gate fails, the task retries as usual and the
  retry reason says how the attempt ended. A run stop is different: that attempt resumes later.
- **Salvage before retrying.** An attempt that ends early (stopped by the watchdog, timed out,
  failed or over its cost budget) but committed work and wrote a `HANDOFF.md` with a summary is
  not retried from scratch: it goes through the gates and merges, logged as `attempt_salvaged`.
  The task shows "merged with caveats" in the plan and a note in memory tells the planner to
  check what the handoff left unverified. If a gate fails, the task retries as usual and the
  retry reason says how the attempt ended. A run stop is different: that attempt resumes later.
- **Watchdog.** Beats every `recovery.heartbeatSeconds`. A `heartbeat` event is logged only
  when the running count or the quietest agent changes, or every 5 minutes. An agent with no output for
  `recovery.hungMinutes` (a response still streaming counts as output) is stopped and its task retried; every
  `recovery.checkpointMinutes` each running worker's files are snapshotted to
  `refs/octoswarm/wip/<run>/<task>` through a throwaway `GIT_INDEX_FILE` (optionally
  pushed with `--push`).
- **Processes that outlive their result.** A CLI should exit right after its final result.
  When it stays alive with no background work left (Claude Code sometimes does after `-p`
  stops a background command), it is stopped after `recovery.resultGraceSeconds` (default 60)
  and its final result counts as the outcome, logged as `agent_lingered`. The watchdog only
  handles agents that go quiet mid-turn.
- **Subagents cut off.** A worker that ends its turn while one of its subagents is still
  running has that subagent stopped by its CLI. Octoswarm labels it `cut_off` (grey with a
  dashed border in the tracker), not failed, logs `subagent_cut_off`, and resumes the
  worker's session with a message asking it to redo or wait for that work, up to
  `recovery.maxContinuations` times (default 2). Each resume is logged as
  `continuation_requested`. If the limit is reached, or the backend has no session to
  resume, the attempt is accepted with a note in shared memory.
- **"Done" that is not done.** A worker whose final message or fresh `HANDOFF.md` says the
  work is unfinished ("I'm still waiting on the subagent", "I haven't finished") is resumed
  once with that quote. Weaker words ("not yet", "TODO") count only when a subagent was also
  cut off. If it still says so, the attempt fails and is retried; it is never merged as done.
- **Pre-handoff sync and checks.** A worker that says it is done while pre-handoff is enabled
  may be resumed to resolve a sync conflict (`handoff_sync`) or a failed `handoff.checks`
  command (`handoff_check`), each logged as `continuation_requested` with its own resume cap.
  A handoff check that still fails after every resume fails the attempt like a merge gate.
- **Backoff.** Retries wait `retryBaseSeconds * 2^(attempt-1)`, capped; the wait is the
  task's `notBefore`, so it survives a resume.
- **Fresh agents.** Every task and every planner revision is a new agent with a new context.
  Continuity comes from memory, handoffs and the merged code, not from a growing transcript.
- **Caps.** Cost, tokens, wall time (active time across sessions) and agent count are
  checked only when the user set them (flag, config, or a limit the planner read from the
  goal). When one is exhausted the run stops starting new work, gives running agents a
  grace period (`stopGraceMinutes`), then stops them; the run can be resumed with a higher
  cap. Ctrl-C does the same: first a graceful stop, then a hard stop. Per-task budgets in
  a plan are advisory and never enforced.

## Engine seam and a Temporal mapping

The orchestrator is a durable workflow written by hand: the event log is its history and
`foldEvents` its replay. The seam that would let a workflow engine run it instead is small:

```ts
interface RunEngine {
  /** Start or continue a run; resolves when it finishes. Must be safe to call again after a crash. */
  execute(runId: string): Promise<RunOutcome>;
  /** Side-effecting steps, each idempotent given its inputs. */
  plan(trigger: string): Promise<PlanRevision>;
  runTask(taskId: string, attempt: number): Promise<TaskCompletion>; // heartbeats while running
  integrate(completion: TaskCompletion): Promise<IntegrationResult>;
  /** External input: a blocker answer, a stop request. */
  signal(kind: "answer" | "stop", payload: unknown): void;
}
```

Today `Orchestrator` implements this in-process (`runPlanning`, `runTask`, `integrate`,
`requestStop`). Temporal is **not** a dependency; this is how the parts would map:

| Octoswarm | Temporal |
| --- | --- |
| a run | a workflow execution (workflow id = run id) |
| the main loop (`loop`) | workflow code: deterministic, only decides what to do next |
| planner revision, worker attempt, gate and merge | activities; workers heartbeat with the watchdog's data, `hungMinutes` becomes the heartbeat timeout |
| retry backoff, attempt limit | the activity retry policy |
| a blocker answer, Ctrl-C | signals |
| `status`, the tracker | queries (or keep the event log as the read model) |
| a milestone (every task of a plan revision merged) | continue-as-new, carrying the run state, to bound history |
| `events.jsonl` | stays as the UI's read model, written by activities |

Session continuation and WIP snapshots remain the activity's own business: Temporal
would retry a worker activity, and the activity would resume the backend session or
restore the snapshot exactly as `runTask` does now.

## Adapters

An adapter turns a brief into a native CLI invocation and the CLI's JSON stream into
`AgentStreamEvent`s (`src/agents/adapter.ts`):

```ts
interface AgentAdapter {
  readonly name: string;
  run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult>;
  version(env: EnvMap): Promise<string | undefined>;
}
```

Most backends need only a `StreamParser` (`feed(record)` / `finish()`) and a command builder;
`runCliAgent` handles spawning, stdin, timeouts, process-group kill, raw logs and line parsing.

| Backend | Command | Subagents |
| --- | --- | --- |
| `claude-code` | `claude -p --output-format stream-json --verbose --include-partial-messages` | `Agent` tool spans via `parent_tool_use_id` and `system/task_*` records, any depth |
| `codex` | `codex exec --json -` | `collab_tool_call` items (see known gaps) |
| `cursor` | `agent -p --output-format stream-json --stream-partial-output --trust` (brief on stdin) | `taskToolCall` spans; the child conversation arrives at completion |
| `gemini-cli` | `gemini --output-format stream-json --prompt …` | `invoke_agent` tool spans; no inner events or child session IDs |
| `opencode` | `opencode run --format json` | task metadata with child session IDs; starts observed at tool completion |

All five backends work for planner, worker and arbitrary configured profiles. Cursor uses Ask
mode for read-only requests; Gemini adds a temporary read-tool policy to plan mode; OpenCode
uses a dedicated agent with a read-tool allowlist. Gemini and OpenCode forbid planner
delegation and can disable worker delegation; Cursor exposes no per-run disable switch.

Cursor's terminal result carries tokens (cache reads and writes reported apart from input), no cost; see [docs/cursor.md](cursor.md). Gemini uses non-overlapping deltas
from aggregate or per-model totals, without assuming cost. OpenCode normalizes cache and
reasoning counts, counts each step once, and requires a terminal stop plus exit zero; a
tool-call step completion alone is not success. Final text is separate from clipped display
events. See [backends](backends.md#capability-limits) and the fixture provenance files
for version assumptions and capability limits.

To add another backend, implement a parser and command builder, register it in
`src/agents/registry.ts`, and add offline fixture tests. Keep backend policy inside its adapter.

## Coordination

One coordinator per run (`src/coordination/`) owns mail and leases and serves six MCP tools
(`send`, `inbox`, `claim`, `renew`, `release`, `who_has`), plus `roster` (who is running, read
from RunState) and the managed-agent, artifact and headroom tools, over Streamable HTTP on loopback; a
stdio bridge forwards to it for CLIs that only launch stdio servers. Each top-level agent launch
registers and gets a bearer credential that fixes its identity; subagents share their parent's.
Use is optional: the worker prompt describes the tools neutrally and nothing requires them.

- Mail is pull-based. `inbox()` returns unread messages and emits `message_read`; broadcasts
  record their recipient snapshot. Unread mail survives resume; a task's next attempt drains
  its earlier attempts' mailboxes, and the planner receives unread `orchestrator` mail in its
  trigger (marked read once the revision is logged).
- Leases have a TTL, are renewed by the harness while the owning process is alive, and are
  released when it exits. While the run stops, exiting agents park their leases instead, and
  replayed active leases stay parked until they expire. The task's next attempt takes them over
  (`lease_released` with `handed_over`, then `lease_claimed`); on resume, parked leases of tasks
  that will not run again are released as `session_interrupted`.
  Task claims and path-glob claims never conflict with each other; path overlap is computed on
  the patterns, so files that do not exist yet are covered.
- A pre-commit hook in each worktree asks the coordinator to check staged paths and rejects
  commits that touch another live agent's exclusive path lease (`commit_rejected`).
- MCP access reaches backends through per-run config files, never the user's global CLI config.

Every change is an event and folds into `state.coordination` with the same reducer the live
coordinator uses, so the tracker and the coordinator cannot disagree.

## Tracker UI

The server binds to 127.0.0.1 (`--host` changes it; see [security](security.md)) and streams a run's log over SSE (history in batches, then a
300 ms tail). The UI folds events with the shared reducer; scrubbing re-folds up to the cursor.
Node components are memoized on a per-agent revision counter, large graphs render only visible
elements, and subtrees collapse, so a few hundred agents stay responsive.

Coordination messages (`message_sent`, distinct from transcript `message` events) are drawn as
directed edges per sender/recipient pair, with broadcasts fanned out to their recorded
recipients. The Messages view builds one feed from the folded state (`ui/src/lib/messages.ts`):
agent mail, refused sends (`message_rejected`), the user's steers and feedback, planner
forwards, briefs, handoffs and system notices, each with a status and what followed. Read state
comes from `message_read` events only; the tracker never calls `inbox()`. Orchestrator mail is
tied to the plan revision that read it (`plan_revised.mail`, or for older logs the latest
revision at the read). The Locks view computes TTL
remaining from the same clock as other counters: wall time when live, the cursor's event time
when scrubbing, so replay is deterministic.
