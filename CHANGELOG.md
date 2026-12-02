# Changelog

Notable changes to Octoswarm. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/). New entries go under
**Unreleased** and move to a version heading when it is tagged.

## [Unreleased]

### Added

- `planning.timeoutMinutes` (default 30) replaces the planner's hardcoded 30-minute limit, so
  planners at high effort on large runs can be given longer; `octoswarm doctor` prints it.
- Feedback no longer freezes dispatch. While a pass reads the user's feedback or answers, only
  ready tasks the feedback names by id wait for it (`planning.feedbackHold`: `named`, the default,
  or `all` for the old behaviour); everything else keeps starting. Feedback that arrives during a
  pass is listed in `<run>/planner-late-feedback.md`, which the planner reads before it answers;
  messages its plan already handles go in the plan's `acknowledged` list (recorded as
  `plan_revised.lateFeedback`) and start no extra pass. The rest, however many, are read by one
  follow-up pass.
- Inbox updates replace earlier versions. A `message_human` post with the same kind and title as
  an earlier message of the run (or naming it in the new `supersedes` field) replaces it: the
  dashboard Inbox, its counts and badge, `octoswarm inbox` and `status --json` show only the latest
  version ("replaces h1"); the replaced ones stay in the log (`octoswarm inbox --history`). The
  planner and worker prompts keep plans, status and progress summaries out of the inbox. The Inbox
  card no longer nests two markdown containers, and shows a worker's task once ("from task lit
  (attempt 1)") instead of its agent id and task id side by side.
- `request_resource` requires `triedAlready`: the open routes tried first (public mirrors,
  open-access copies, alternative datasets, building the tool). Prompts and the tool description
  limit requests to what the run cannot obtain itself: credentials issued in the human's name,
  money, signed agreements or applications, physical-world actions. The Requests view, the Inbox
  notice and `octoswarm requests` show it.
- `ideas.register` (optional): a repository path for a running register of hypotheses and ideas
  that planner and worker briefs ask agents to keep up to date, test cheaply and route to handoffs.

- Resource requests. A new `request_resource` coordination tool lets any agent ask the human for
  what only they can provide (`credential`, `dataset_access`, `compute`, `budget`, `tool_install`,
  `api_quota`, `human_action`, `other`) as a structured request: what to provide, why and which
  tasks it unblocks, a drop path inside `requests.secretsDir` or an action, the workaround, an
  urgency, and `satisfiedWhen` checks (file exists, env var set, command exits 0). Events
  `resource_request_filed` (refiling the same request updates the open one) and
  `resource_request_resolved` (satisfied, fulfilled, declined, withdrawn) fold into
  `state.resourceRequests`; each new request posts a `request` notice to the Inbox. The
  orchestrator runs the checks every `requests.checkMinutes` (5); when one is met or fulfilled,
  its blocked tasks are requeued and the planner is told; a decline tells the planner to go on
  with the workaround. `octoswarm requests [--open] [--json]`, `octoswarm request fulfill <id>
  --from-file <path>|--stdin|--note` (installs the file at the drop path, mode 600, owned by the
  run's user, never printed) and `octoswarm request decline <id> --note`; `status` and `status
  --json` include them. Dashboard: a Requests view with an open-count badge, the exact command
  per request, Mark done and Decline. Text that looks like a secret is refused in requests and
  notes. A `blocking` request open `health.requestOpenHours` (24) is a `request_open` warning.
  Worker, planner and full-autonomy prompts route human-only needs through the tool
  (`withdraw_request` withdraws one). See [Resource requests](docs/coordination.md#resource-requests).
- Messages to the human. A new `message_human` coordination tool lets any agent (planner, critic,
  worker) post to the human operator: a `finding`, `direction`, `handoff`, `question` or `alert`,
  with a title, a short markdown body, an importance and links. Each is a `human_message_posted`
  event folded into `state.humanMessages`; acks go through the run's inbox as
  `human_message_acked`. The dashboard has an Inbox view with an unread badge in the run header
  and sidebar, kind filters, mark read, and desktop notifications for messages that arrive while
  the page is open (also on the lite first screen). `octoswarm inbox [--unread] [--json]` and
  `octoswarm inbox ack <id...>|--all` do the same from a terminal, and `status` shows the unread
  count. `notify.human` caps messages per hour (`maxPerHour`, 30; `0` for none) and can run a
  command or POST a webhook per message (off by default, values redacted). The worker and planner
  prompts describe the tool. See [Messages to the human](docs/coordination.md#messages-to-the-human).
- Run-health escalation (`health.escalation`, on by default). A critical finding open
  `afterMinutes` (45) gets a dedicated planning pass whose brief leads with the finding, its data
  (worker capacity and the dependency funnel, failing tests with their classification and owners,
  free resources, budget pace) and what resolving it takes. The plan must answer in a new `health`
  field (`resolved` or `acknowledged`, with the plan and its changes); Octoswarm checks a
  `resolved` answer against the applied plan per detector (enough ready work for `underutilized`,
  an owning task per failing test for `red_streak` and `main_stuck`, lower load for admission and
  heavy-slot findings, cancel or rescope for `repeat_reaps`). A missing or failed answer is
  escalated again after `repeatMinutes` (60); after `maxPasses` (3) the finding needs a human,
  shown in `status`, the dashboard badge and Queue view, and sent to `health.notify` once.
  `acknowledged` with a reason snoozes it for `repeatMinutes`. New events `health_escalated`,
  `health_escalation_answered`, `health_escalation_unanswered` and `health_needs_human`. See
  [Escalation](docs/configuration.md#escalation).
- Scoped environment variables for agent CLIs and gates: `env.vars` for all of them,
  `env.agents.<planner|critic|worker>.vars`, `env.gates.vars`, `backends.<id>.env` and
  `roles.<name>.env`, later scopes winning. Values can reference `${NAME}` from the host or `.env`,
  `null` removes a variable, and `env.inherit: false` with `passthrough` lists (`AWS_*`) limits what
  the host environment passes on. `OCTOSWARM_*` names are rejected. `octoswarm env` shows what each
  agent would get and from which scope, values masked. Credential-named values are replaced with
  `[REDACTED]` in the event log and raw agent logs. See
  [Agent environment](docs/configuration.md#agent-environment).
- A heavy command stopped as a runaway `resources.reaper.maxRepeats` times (2) unchanged (same
  agent, directory and arguments) is refused when the agent runs it again: its shim prints why and
  exits 77 without running it. Changing it, or one run that ends on its own, lets it run again. `0`
  never refuses.
- Red queue (`merge.promote.redQueue`, on in queue mode). A red promotion's failing tests are
  rerun on the last green commit with the optional `rerun` command (`{tests}` or `{files}`) and
  classified as regression, pre-existing, new or unknown (cached, `promotion_classified`); the
  planner's report lists them with suspect merges and asks for a task that names each (new `fixes`
  task field). After that planning pass (or `autoFixAfterMinutes`, 30) every unnamed failing test
  gets an orchestrator fix task (`fix_task_created`). After `holdAfterFailures` (2) red promotions
  in a row, or `holdAfterMinutes` (120) without the base branch moving while merges wait, a
  fix-first hold makes other finished tasks wait to merge until a promotion is green
  (`queue_hold_started`, `merge_held`, `queue_hold_ended`); fix tasks merge and promote at once.
  See [Red queue](docs/configuration.md#red-queue).
- Run health (`health`, on). Once a minute, detectors for the base branch not moving
  (`main_stuck`), red promotion streaks, admission paused, the runaway stop rate, the same command
  stopped repeatedly, failing or timed-out planning passes, and heavy-slot starvation emit
  `run_health` findings (`warn`/`critical`, with hysteresis). They head `octoswarm status` (a
  `health:` section, also in `status --json`), show as a badge in the dashboard header and in the
  Queue view, go into every planning pass with advice, wake the planner for new critical findings
  (then at most every `feedbackMinutes`), and can run an optional `notify` command or webhook. See
  [Run health](docs/configuration.md#run-health).
- Run health detector `underutilized`: work remains but fewer workers than a quarter of capacity
  (`health.underutilizedShare`, at least `underutilizedAgents` 4, at most half; capacity is the
  worker limit or the day's peak when lower) ran for `underutilizedMinutes` (30, critical at 60)
  while memory, admission, heavy slots, gates and the budget did not hold the run back, and not
  while it winds down. The reason gives running vs capacity, the dependency funnel, free memory,
  and budget left with the last hour's burn and how long it lasts at that pace (or the pace the cap
  allows); the planner is told to add independent parallel work rather than funnel it behind one
  task, and not to ration below the allowed pace. Its reason is refreshed every `feedbackMinutes`.
- Repeated runaways are counted per task as well (`resources.reaper.maxRepeats`): a heavy command
  stopped that many times in one task with the same arguments and directory is refused for the
  task's later attempts too, and after a resume (`heavy_refused`). The planner hears once with
  the peak, and reaps are counted per task. Heavy-command estimates are learned per task. See
  [Repeated runaways](docs/resources.md#repeated-runaways).
- Admission by measured footprints (`resources.admission.fit`) and an adaptive worker limit
  (`resources.admission.adaptive`, `concurrency_adjusted`) that steps down while runaways keep
  being stopped and back up once memory is calm. See
  [Admission by measured footprints](docs/resources.md#admission-by-measured-footprints).
- Runaway processes are stopped (`resources.reaper`, on by default). An agent's heavy command is
  stopped when its processes and containers together use more than `resources.heavy.maxCommandGB`
  (default an eighth of the memory limit, at least half of it up to 8 GB), run past
  `resources.heavy.maxCommandMinutes` (default five typical runs, at least 30 minutes), make no CPU
  progress for `reaper.hungMinutes` (10) while memory is under pressure, or, at `memory.high` for
  `reaper.pressureGraceMinutes` (2), use more than `reaper.estimateFactor` (2) times their learned
  estimate (largest first). An agent over `reaper.maxAgentGB` (1.5 times the command limit) loses
  its largest tool, never its CLI. Gates are exempt. Processes get SIGTERM then SIGKILL; containers
  `docker stop -t 10` then `docker kill`. The tool call fails with `killed by Octoswarm: <reason>`
  (a command stuck in the kernel no longer holds the shim: SIGUSR1 makes it return), the agent gets
  a message, a `process_reaped` event is logged, and `octoswarm status` shows recent ones under
  `runaways:`. Memory now counts containers attributed by the `octoswarm.heavy` /
  `octoswarm.owner` labels (heavy commands export `OCTOSWARM_HEAVY_ID` for this) or by a
  `docker run --name` in the tree, and those peaks feed admission estimates, gates included. See
  [Runaway processes](docs/resources.md#runaway-processes).
- Pre-handoff sync and checks (`handoff.sync`, `handoff.checks`, `handoff.maxSyncResumes`,
  `handoff.maxCheckResumes`). When a worker says it is done, Octoswarm commits leftovers, brings
  the merge target into the task branch (merge or rebase, default merge), and runs per-branch
  command checks in the worktree before gating. Conflicts and check failures resume the same
  session to fix them; spent sync resumes abort the sync and the branch gates as before. Events:
  `handoff_sync_result`, `handoff_check_result`, and `continuation_requested` with reason
  `handoff_sync` or `handoff_check`. Handoff checks reuse the gate syntax (including
  `paths`/`skipPaths` and heavy-slot admission); a pass on a tree is not rerun by a merge gate
  with the same command. In a measured 21 h run, 49 of 63 failures were merge conflicts (median
  135 min to resolve via a new task and gates) and about 57% of heavy gate failures were
  typecheck/export issues the worker could have caught; fast checks belong in `handoff.checks`,
  heavy suites stay in `gates`. See [Handoff](docs/configuration.md#handoff).
- Gates (`gates`, `completionGates`, and test tier commands) accept optional `paths` and
  `skipPaths` so a check runs only when the diff touches matching files; skipped gates log as
  passed with `reason: "paths"`.
- The merge-check limit adapts to the machine: `resources.heavy.maxGates` defaults to `"auto"`,
  which starts at `minGates` (a quarter of the cores, at least 2: the old fixed default) and admits
  one more check per `gateStepSeconds` (60) while checks wait, pressure is ok and the 1-minute load
  is under `gateCpuPercent` (85) of the cores, stepping back down while it is over. A number still
  fixes it. The four settings are re-read when the config file changes, without a restart.
  `octoswarm status`, `headroom` and `resource_status` show checks running, waiting and the limit.
  A live run had 14 checks running and ~35 waiting for a slot at the fixed cores/4 limit while
  memory had room.
- **`integrationGates`** — a heavy gate suite on the integration branch head, on a schedule
  (`everyMerges` / `everyMinutes`) and at completion, without blocking merges and in a heavy-slot
  lane of its own (outside `resources.heavy.maxGates`), so slow suites can leave the per-merge gates.
  On failure Octoswarm bisects first-parent merges to the culprit and hands it to the planner as a
  fix (`onFail: "fix"`, default) or reverts it (`onFail: "revert"`). See [Integration gates (tiered gating)](docs/configuration.md#integration-gates-tiered-gating).
- Merge conflicts can go back to the task's own session to rebase and resolve before the planner
  adds a merge task (`merge.conflictRetries`, default 2). Generated paths take the integration
  branch's side and optional regenerate commands (`merge.derived`); append-only lists use git's
  union driver (`merge.union`). Two tasks that keep conflicting on the same files stop racing
  (`merge.loopAfter`); past `merge.maxMergeTasks` planner merge tasks for one origin, the run
  records that merging needs your attention. The planner sees conflict hot files each pass. See
  [merging](docs/merging.md).
- **`merge.batch`**: branches waiting for a merge-check slot are batched when their changed paths
  are pairwise disjoint (up to `maxSize`, 6, shrinking as batches fail more often). Each branch
  first passes its per-branch gates (`has-commits` and gates with `"stage": "branch"`); the rest
  run once on the batch's combined tree, and the integration branch fast-forwards once with a
  merge record per task. A failing batch is bisected: the good branches land, the culprits fail
  their gate. `merge_batch_started` / `merge_batch_result` events. See
  [Merge batching](docs/configuration.md#merge-batching).
- Free disk space is a resource like memory. The governor samples free space on every filesystem
  holding the repository, the worktrees and the run directory (plus `resources.disk.paths`). Under
  the floor, `resources.disk.minFreeGB` (5) or `minFreePercent` (2) of the filesystem, whichever
  is larger, new tasks and spawns queue and heavy commands start one at a time; under half of it
  heavy commands and merge checks wait too. Admission resumes at 1.25 floors free. `headroom`,
  agent warnings, the planner's resource note, `resource_status` events, the dashboard header and
  a new `resources:` line in `octoswarm status` show it. A restart that started ~50 gates at once
  filled a 581 GB root disk with worktree build caches and exports in about 30 minutes, and the
  run had no way to notice. See [disk space](docs/resources.md#disk-space).
- Merge checks take heavy slots in the run's priority order, and at most `resources.heavy.maxGates`
  of them run at once (default a quarter of the CPU cores, at least 2; `0`: no limit). Slots used
  to be first come, first served on memory alone. A resume that re-gated 50 tasks admitted all 50
  within a second on a 56-core machine (load 400, memory 94%), so a 12-minute check took over 30
  minutes, and the tasks the planner had put first finished no sooner than the rest. A check
  waiting for the limit does not hold up agents' heavy commands queued behind it.
- Merged tasks' worktrees are removed while the run goes on (`prune.merged`, default `remove`).
  They used to stay until the run ended, so a long run kept every finished task's checkout with
  its build outputs and caches. The prune passes now remove a merged task's worktree once git
  confirms that its branch and checkout are in the branch it merged into, nothing is uncommitted
  or untracked, and no managed child can still merge into it; plain `git worktree remove` refuses
  anything else. The branch follows `prune.branchRetentionDays`. `clean` keeps the worktrees but
  removes their gitignored files; `keep` restores the old behavior. `octoswarm prune` lists and
  removes them too; `attempt_pruned` and `branch_pruned` carry `reason: "merged"`.

### Changed

- **`mergeInQueue` failed promotions are reported, not undone.** When the queue head fails a
  promotion gate, the planner gets one message with the gate, its output, the queue head, the last
  green commit and the merges since last green (task ids, titles, branches, short SHAs); the base
  branch stays at last green and the queue keeps taking merges. A head is reported once per failing
  gate. No bisect, revert or escalation runs in queue mode any more: `merge.promote.onFail` accepts
  only `"report"` (the default; `"revert"` and `"fix"` are config errors) and
  `merge.promote.escalateAfter` and the `promotion_escalated` event were removed. Promotion cadence
  defaults to `everyMerges: 6` with `everyMinutes` off (was 4 merges or 10 minutes). The `queue:`
  status line shows promotions and the last failure instead of revert and escalation counts. Gated
  mode and `integrationGates` are unchanged. See the
  [migration notes](docs/configuration.md#migration).
- **Behavior change: `merge.mode` defaults to `"mergeInQueue"`.** Finished branches merge into the
  integration branch immediately (only `has-commits` and a clean merge on the branch); the queue head
  is tested on a promotion schedule (`merge.promote.everyMerges` default `6`, `onIdle` default
  `true`) and promoted to the base branch when green; failures are reported to the planner (see
  above). Per-merge command gates, `tests.smoke`, `tests.merge`, and
  `integrationGates.gates` run at promotion; `merge.batch` applies only in `"gated"` mode. Set
  `"merge": { "mode": "gated" }` to restore the previous per-branch gating and landing only at
  completion. See [Merge modes (mergeInQueue)](docs/configuration.md#merge-modes-mergeinqueue).
- Heavy-slot estimates follow recent behavior: a command's expected peak is the 80th percentile
  of its last 6 measured peaks (the second largest) instead of the largest of the last 8, so one
  outlier no longer holds every later run's reservation up. Command gates learn their peak from
  their own process tree (they were never measured, so every check reserved the fixed default)
  and are keyed by their identity (command and shard count, shown as `merge check: <name>
  #<hash>`); a gate whose command changes starts from `heavy.defaultEstimateMB` instead of what a
  different check used. See [Heavy commands](docs/resources.md).
- A concurrency limit the planner sets on its own no longer caps workers; only config/flags and a
  user-requested limit bind. In a live run the plan kept `concurrency` at 26 for about six hours
  while 9–36 tasks were ready, load stayed 2–5 on 32 cores, and roughly 98 task-hours of ready
  work sat idle under the cap.

### Fixed

- The event log no longer redacts the resource-request secrets directory. A variable such as
  `PROJECT_SECRETS=/srv/secrets` was scrubbed as a credential, so drop paths and checks under it
  read `[REDACTED]/...` (in requests, handoffs and operator items alike) and a request's check could
  never match. Values that are `requests.secretsDir` or a path inside it are kept; real credential
  values are still redacted.
- Adaptive admission (`resources.admission.adaptive`) no longer lowers the worker limit for runaways
  stopped with no memory pressure (timeouts, hung commands, one command over its own memory limit);
  it lowered a nearly idle run to `minAgents` with 230 GB free. Once calm the limit now doubles each
  step instead of rising a quarter, and turning `adaptive` off drops a limit it had set.

- **Promotions no longer starve behind agents' heavy commands.** In a live `mergeInQueue` run the
  promotion gate waited 1 h 45 min for a heavy slot: it was outside the `minGates` guarantee and had
  no priority, so it queued behind agents' Godot imports and exports. Promotion, integration and
  completion checks now go first in the heavy-slot queue, ahead of agents' commands and
  prioritized merge checks. They start whenever memory in use plus their own estimate fits under
  the soft mark, whether or not `minGates` is set and whatever merge checks hold. If one waits
  `resources.heavy.starvedGateMinutes` (default 10) with memory still over the soft mark, new agent
  heavy commands wait until it starts (running ones are not stopped). A `promotion_starved` event
  (`phase` `paused`, then `resumed`) records memory in use, the soft mark, the limit, the check's
  estimate and the agents' commands. See [Heavy commands](docs/resources.md#heavy-commands).
- **A gate killed from outside is run again instead of failing.** A gate step that dies from
  SIGTERM or SIGKILL (exit 143 or 137) that Octoswarm did not send, as opposed to its own timeout
  or cancellation, is an infrastructure fault. Octoswarm reruns it up to twice and records a
  `gate_killed` event with the signal, attempt and, when known, the sender (the kernel's OOM
  killer); only a normal failure, or a kill on the last run, fails the gate. This applies to merge
  gates and batch checks in `"gated"` mode, handoff checks, promotion gates in `mergeInQueue`, and
  integration and completion gates. On a live run, promotion gates failed with exit 143 because
  worker agents stopped their own test runs with `pkill -f`. See [Quality gates](docs/configuration.md#quality-gates).
- **Agents' `pkill` and `killall` no longer reach gates.** Agents get owner-scoped `pkill` and
  `killall` wrappers first on their `PATH` (`processes.guardKills`, default on). The wrappers never
  signal the orchestrator or a running gate's process group; on Linux they also signal only the
  caller's own processes. Full-path `/usr/bin/pkill`, raw `kill <pid>` and `docker kill` are not
  covered. See [Leftover processes](docs/resources.md#leftover-processes).
- Worker briefs in `mergeInQueue` mode described the integration branch as reverting merges that
  break it. They now say it is an untested merge queue: the base branch only moves to a green
  promotion, and a failed promotion goes to the planner without a revert. The worker template
  tells agents to stop only the processes they started, by PID, and never with broad `pkill -f` or
  `killall` patterns.
- An explicit `resources.heavy.minGates` now guarantees that many merge checks run at once
  (within `maxGates`) when the memory they use is really free. It was only a floor of the gate
  count, so checks still waited on the growth other heavy commands were expected to have, and on
  an agent's command first in line that did not fit; a live run with `minGates: 20` held 8-12
  checks while 27 waited and the working set was at 55% of its limit.
- A run killed mid-git-command resumes. Git never removes another process's lock file, so a
  SIGKILLed orchestrator left `index.lock` in the memory worktree, and on resume the next memory
  commit (`git add -A failed (128): Unable to create '.../_memory/index.lock': File exists`) ended
  the whole run as failed. Now: on startup (and again after a resume stops the earlier session's
  processes) stale `index.lock`, `HEAD.lock` and ref locks in the repository and the run's
  worktrees are removed (`git_locks_removed`). A lock counts as stale when no running git process
  works in or names its checkout (from `/proc` on Linux, `ps`/`lsof` elsewhere), or when it is
  older than 10 minutes and that cannot be told, or it is a ref lock. A git command that finds its
  lock taken is retried 5 times over about 10 s, and a stale lock is removed at once. A failed
  memory commit no longer fails the run: it is a `bookkeeping_failed` warning and is retried with
  backoff (30 s doubling, at most 5 min; the files stay on disk). If committing a worker's
  leftovers fails, the attempt is retried instead of the run failing. Merge failures keep their own handling.
  See [Stale git locks](docs/troubleshooting.md#stale-git-locks).
- A branch the planner accepts as it stands keeps the gate passes recorded on its tree. Gates that
  modify tracked files (an engine re-importing assets) left the worktree dirty, and accepting
  committed those edits as leftovers, which changed the tree and re-ran every gate. Now those edits
  are restored when a gate already passed on HEAD's tree, so the branch merges on the recorded passes.
- Every planning pass now lists the open tasks that can never start because a dependency failed,
  was cancelled, is blocked or does not exist, with the cause for each, and says how to fix them
  (`unblock`, a replacement dependency, or `cancel`). Before, the planner heard about them only when
  no task at all could run, and a busy run never gets there. In a live run, a merge task kept
  depending on a task the planner had cancelled and replaced, and it stayed pending for over an
  hour while 49 other tasks were gating.
- Merges no longer wait for planning passes. A pass ran inside the merge lock for its whole length,
  because the planner read the integration checkout, so every branch that passed its gates waited
  for the planner to finish thinking. The planner now reads its own checkout (`_planner`, detached
  at the integration branch's commit when the pass starts, reset and cleaned before each pass).
  In a live run, a 10-minute pass held 13 gated branches, which then merged within 4 seconds of
  each other once it ended.
- Merge checks waiting for a heavy slot now follow the planner's current `priority` list. A check's
  place was read once, when it joined the queue, so a revision that moved a task up did not move a
  check that was already waiting. In a live run, two tasks that 18 and 15 open tasks depended on
  waited behind 13 leaf checks, and moving them up the priority list could not change that.
- Committing a finished worker's leftovers no longer commits truncated files. A tracked file that is
  empty in the worktree but not in `HEAD` is a write that a full disk or a kill cut short, not an
  edit, so it is restored from `HEAD` and listed as `truncated` in `leftovers_committed` (a warning
  in the run log). New empty files are still committed. A run whose disk filled committed empty
  Godot `.import` files to a task branch, and the merge carried them into integration.
- `prune.merged: "remove"` now removes merged worktrees that hold uncommitted or untracked files.
  It used to keep them, and after a merge nearly every worktree has some: gate and agent tool runs
  rewrite tracked import and lock files. On a 270-worktree run, 98 of 142 merged worktrees (about
  300 GB of checkouts) could never be pruned. Their files are snapshotted to the task's WIP ref
  first, as abandoned attempts' are, and `attempt_pruned` records the `wipSha`; the ref is deleted
  with the branch after `prune.branchRetentionDays`.
- A slow machine no longer fails the whole run at an agent launch. Every launch with the
  coordination server ran the CLI's `--help` with a 10 s limit, and any failure stopped the run.
  On a 56-core host at load 400 with memory stalled, `claude --help` took longer than that while a
  planner pass started; the run failed and stopped its 25 agents. The result is now kept per
  executable for the process, concurrent launches share one probe, and a timed-out or killed try
  is retried with 30 s and 60 s limits. A missing executable still fails at once.
- A full disk no longer corrupts the event log. A failed append (ENOSPC, EIO) used to leave its
  partial line in `events.jsonl`, and the next event was appended to the same line; one such
  record in the middle of the log made the whole run unreadable, and `status` and the supervisor
  could not tell that from "no run". An append that fails is now cut back to the last complete
  event (retrying the cut before any later write), its sequence number is not used, and the run
  starts no new agent until the log takes writes again (`event_log_recovered`).
  Readers recover every complete event around torn records, including one glued after a torn
  prefix, and warn with the counts; reopening the log rewrites it without them and keeps the
  original as `events.jsonl.torn-<time>`. Only a log with no complete event is unreadable.
- A run whose state cannot be read is never treated as no run. The CLI exits 3 for it and 4 for
  no run (2 stays usage and config errors), `octoswarm run` refuses to start beside an unreadable
  latest run unless given `--allow-unreadable`, `runs` lists unreadable runs, and
  `octoswarm status --json` prints one object (`status`: the run's, `unreadable` or `none`) for
  supervisors. See [supervising a run](docs/troubleshooting.md#supervising-a-run).

- The resource governor no longer counts page cache as memory in use. It took the working set
  as `memory.current - inactive_file`, so active file cache (git objects, assets, build outputs
  read over and over) read as pressure: on the GHOSTLINE run, 10.7 GB of anon plus 37.5 GB of
  active cache read as 81% of 61.2 GB, and heavy commands sat at 2 running / 79 waiting on an
  idle box (load 0.5 on 32 cores, memory PSI 0). The working set is now `memory.current` minus
  all file LRU pages and reclaimable slab, plus dirty and writeback pages (anon, shmem, kernel
  memory), 19% on the same numbers. Memory pressure (PSI) is a signal of its own: stalls raise
  the level and hold new heavy commands even when the working set is small, while a working set
  past `hardPercent` with no stalls blocks heavy commands only from halfway to 100%. Heavy
  command peaks count anonymous memory, not mapped files. Hosts without a cgroup limit on
  kernels before 3.14 estimate `MemAvailable` from its parts instead of counting all cache as
  used.
- A resumed run no longer waits for the gates of tasks the crash caught in gating or merging
  before starting new work. Those tasks are re-gated and merged in the background, like any
  finished attempt, while ready tasks are dispatched; their gates still wait for heavy-command
  slots. Re-gating used to run one task at a time before the first dispatch, which left every
  worker idle for as long as all those gates took together.
- Tools an agent started no longer outlive its attempt. Claude Code runs each Bash call in its own
  process group, so stopping the CLI left Blender, Godot, ffmpeg and dev servers running under
  init, holding memory and heavy slots. Agents and gate commands are now stamped with
  `OCTOSWARM_RUN_ID`/`OCTOSWARM_OWNER`; when an attempt ends, everything stamped for it or seen in
  its process tree gets SIGTERM, then SIGKILL after `processes.graceSeconds` (10), its heavy
  slots are released and labelled or `--name`d containers are removed. Command gates run in their
  own process group and are stopped the same way on timeout and when they return (they used to
  SIGTERM only the shell). A resumed run stops what the crashed session left. Each cleanup is a
  `processes_reaped` event, shown as "Cleaned up" in the agent's trace. `"processes": false`
  turns it off. See [leftover processes](docs/resources.md#leftover-processes).
- An agent that was interrupted and then continued (resumed, retried or forked from its session)
  no longer counts its live cost estimate on top of the continuation's report, which already
  includes the interrupted turns. The estimate is dropped and shown as a cost correction when the
  continuation reports its session total, live and when an old log is replayed (the GHOSTLINE log:
  $690.89 to $675.35).
- Heavy commands no longer block an agent's tool call past its prompt cache. A shim gives up after
  `resources.heavy.maxWaitSeconds` (200) with exit code 75 and a `queued:` line (place in line,
  estimated wait, how to retry); a rerun of the same command keeps its place.
- The agent graph no longer re-centres whenever agents appear. It opens (and a replay starts)
  centred on the orchestrator at a readable zoom, then stays where you leave it, live, in replay
  and while scrubbing; the layout keeps the orchestrator in place as the graph grows. A target
  button centres on the orchestrator, and a **Follow new agents** toggle, off by default, restores
  the camera that follows new work.
- Cursor cache writes are priced at the cache-write rate: a Claude model run through Cursor
  ($2.50 per million written tokens for Sonnet 5.5) was priced at the input rate ($2). Old logs
  keep the cost they recorded.
- `backends.cursor.tokenRatePerMTok` counts the Cursor Token Rate ($0.25 per million tokens on
  Teams and Enterprise plans) on third-party models run through Cursor; it was never counted.
- Cursor Task subagents are marked "cost not reported by Cursor": Cursor reports no usage for
  them, and the parent's usage leaves their model calls out.
- A Claude Code profile's `effort` is passed as `--effort`; it was ignored.
- `composer-2.5-fast` is priced at Cursor's $3 / $0.50 cached / $15 (it was $1.50 / $0.35 / $7.50).
  Built-in prices added for Grok 4.7 and Cursor Grok 4.6 (and their fast tiers), Gemini 3.7 and
  3.8 Flash, Claude Haiku 5.5 and `gpt-5.6-sol`/`terra`/`luna`, which showed "n/a" before.
- Codex cost estimates were about half of OpenAI's prices: `gpt-6-astra` is now $10 / $1 cached /
  $12.50 cache writes / $50 output per million tokens (it was $5 / $0.50 / $30), and `gpt-5.5`
  $5 / $0.50 / $30. Cache writes are priced (`cacheWritePerMTok`, `cacheWrite1hPerMTok`), and
  Codex reasoning tokens are no longer counted twice. Claude prices match Anthropic's list
  (Opus 5.5: $4 / $0.20 cached / $5 5-minute and $8 1-hour writes / $20). Old logs show Codex
  estimates repriced.

### Security

- Agents no longer inherit global MCP servers, plugin servers or account connectors. Each sees
  the coordination server, the repository's servers and `backends.<id>.mcpAllow`;
  `backends.<id>.mcp: "inherit"` restores the old behaviour. Global CLI files and logins are
  never modified.

### Added

- `context.maxToolOutputTokens` (default 4000) caps what one shell command adds to an agent's
  context: `BASH_MAX_OUTPUT_LENGTH` for Claude Code, `tool_output_token_limit` for Codex.
- Worker briefs ask for tool calls under `context.pollSeconds` (240): longer commands run in the
  background and are checked on within that. They also ask agents to read files in ranges and to
  tail or search logs.
- Abandoned attempts (failed or cancelled, not continued, nothing merged, no claims) have their
  worktrees pruned during the run, every 10 minutes by default, freeing their disk. The event log is
  never rewritten: `attempt_pruned` records each removal and the bytes freed, and the branch is kept
  for 3 days so a retry or an `accept` recreates the worktree. `octoswarm prune [--run id]
  [--dry-run]` lists what qualifies with sizes and removes it, through the orchestrator when the
  run is live. Configure with `prune` (see the configuration guide).
- A **Hide old attempts** toggle, on by default, draws each task once on the agent graph, as its
  current or latest attempt. Earlier attempts it continued or retried (interrupted by a crash or an
  upgrade, or superseded) fold into it: their spawns, messages and merges attach to it, their
  messages join its thread on the message board labelled with the attempt they came from, and its
  side panel lists every attempt with status, time, cost and whether its session was continued.
  Abandoned attempts and their messages are left out. Totals do not change. A **N hidden** button
  shows everything separately again.
- `roster` coordination tool: who is running in the run, one compact line per task (task id and
  title, agent, worker or managed, `backend:model`, status including waiting on children and
  queued, parent, owned and claimed paths, run time and live progress), with the caller, its
  parent and its children marked. Optional `query` (words or a path) and `includeRecent` minutes;
  20 lines by default with the rest counted. Built from RunState, so it holds after a resume or
  replay. The worker prompt tells agents to use it before sending and to send by task id.
- Forked starts ([docs/forking.md](docs/forking.md)). Claude Code workers fork a warm base session
  that holds the shared part of the worker brief, so their first request reads it from the prompt
  cache instead of writing it. Retries on the same model continue the failed attempt's session
  (fork or resume) with a short retry brief. `spawn` takes `fork: true` to start a managed agent
  from its caller's session. Worker briefs put the shared part first and the task last
  (`<!-- octoswarm:task -->` in `prompts/worker.md`). New config: `fork.enabled`, `fork.base`,
  `fork.retries`, `fork.baseMaxAgeMinutes` and `spawn.forkDefault`. New events: `fork_base_ready`
  and `fork_base_failed`; `agent_session` gains `forkedFrom`, `fork` and `forkedFromAgent`, and
  `usage` gains `settled` (the backend reported the session's totals). A
  fork's inherited usage is not counted twice. The dashboard shows each agent's cache hit rate,
  its first request's cost and how it started, and the run's cache share and first-request cost.
  `pnpm bench:fork` compares cold and forked starts.
- Full autonomy (`"autonomy": "full"`, `--autonomous`): agents never ask the user. Questions go to
  the planner (or a spawned agent's parent), which answers them in its plan's new `answers` field.
  Each answer is recorded in `decisions.md` with its reason, and a blocked task it answers is
  requeued with the answer. Handoffs list **Decisions made** and **Blocked on operator** instead
  of **Needs a decision**. Operator items (new `operator.md`, memory kind `operator`) never block
  and are shown in `blockers`, `status`, `result` and the dashboard, whose Needs-you section
  becomes **Decisions**. `send` to `user`, `human` or `operator` reaches the planner, or the
  parent of a spawned agent. New optional event fields: `run_started.autonomy`,
  `run_resumed.autonomy`, `user_answer.source: "planner"` with `reason` and `agentId`. The default
  (`ask`) is unchanged.
- Opt-in model escalation (`escalation`, `--escalation`): a ladder of models, weakest first. A
  failed attempt's retry runs on the next model of the ladder. Each step is logged as
  `task_escalated` and shown in the dashboard's task panel and agent model chip. Unset, retries keep
  the same model.
- Dependency analysis in planning. Each task declares a kind and reason for every dependency
  (`interface`, `data`, `file`, `order`), a size, what it `provides` and `consumes`, the files to
  read first (`readFirst`) and its exact `tests`. The planner is told to work out dependencies up
  front, drop ordering-only edges and break hard ones interface-first (contracts, then parallel
  lanes, then integration). The orchestrator logs each plan's critical path, width, parallelism
  and questionable edges, plus how complete its briefs are.
- Plan critic (`planning.critic: auto|off`, default `auto`; `planning.criticModel`): a chain-like
  draft with unneeded edges gets one critic pass that justifies or removes each edge.
- `replan.onUnderutilized` (default on): a debounced planner pass when workers are idle while
  pending tasks wait only on edges with no technical need, and an `unblock` plan action that drops
  such edges from a task that has not started.
- Worker briefs open with a "Start here" section (files to read, contracts, the task's tests)
  and "Getting to the output" guidance: targeted edits, no restated code, short structured
  handoffs, no re-verifying merged work, parallel generation of many similar pieces.
- Dashboard: the Tasks view shows the plan's critical path, width and parallelism, dashes unneeded
  edges and shows each edge's reason on hover; plan revisions show the parallelism change.

- The tracker says how a cost was counted: "reported by CLI" or "estimated" with the price table's
  date, in the run header, the agent panel and the result.
- Starting runs from the dashboard, behind `octoswarm serve --allow-launch` (off by default; see
  docs/security.md). **New run** picks a git repository under the served folders and takes a goal
  (typed, or loaded from a file in the repository), a planner, worker models with notes, merge and
  completion gates prefilled from `octoswarm init` suggestions, an optional title and config
  overrides. No budget is set unless you add one. It shows a summary first, then starts
  `octoswarm run` detached, so the run outlives the dashboard and resumes as usual. Run headers
  get **Stop** (graceful or now) and **Resume**. Sign in with the one-time link or the token
  `serve` prints (also saved in `~/.octoswarm/serve/<port>.token`). Every start, resume and stop
  records who asked (`run_started.launch`, `run_resumed.launch`, `stop_requested.by`).
- **Add task** on a running or stopped run: a title, a description, an optional model and priority.
  By default it goes to the planner as a task request, and the planner adds it with dependencies
  and owned paths and links it (`request` on the task). "Run it as written, now" creates the task
  at once (`task_added`), and the planner plans around it. Requested tasks are tagged on the graph
  and marked on the timeline.
- `octoswarm run --goal-file <file>`. `octoswarm resume` reuses the run's recorded config file
  when `--config` is not given.
- Completion gates (`completionGates`, `--completion-gate`): commands run on the integration branch
  before a run is marked complete, even when the planner set `finishWhenDone`. A failure goes back
  to the planner with the output, and after 3 in a row the run fails. The planner brief lists the
  gates and tells the planner not to hand the final completion check to a worker.
- `octoswarm init` writes `.octoswarm/config.json` with merge and completion gates suggested from
  `package.json` scripts, Makefile targets, or Cargo and Go projects.
- Gates can be plain strings (`"gates": ["has-commits", "pnpm test"]`); `--gate` adds one for a run.
  `doctor` lists the gates. `doctor`, the start of a run and the run log warn when no command gate or
  no completion gate is configured. Failed gates appear in the live log with their output.
- Feedback to the planner: `octoswarm feedback "..."` (or `steer planner`), and a Send feedback box
  on the Goal and planner panels. Feedback starts a planning pass at once, or right after the
  current one. The pass can `forward` tailored messages to running agents (delivered like the
  user's own), add, cancel or `prioritize` tasks, and record decisions. Feedback is marked read in
  the same `plan_revised` event, so it is handled exactly once. The panels, timeline and graph show
  the feedback and its forwards.
- Replan triggers: agents' mail to the orchestrator and new "Needs a decision" items start a
  debounced planning pass (`replan.onMail`, `replan.onDecisions`, `replan.quietSeconds`).
  `replan.afterMerges` adds a pass every N merges (unset by default). A task that merged with
  caveats after a salvage starts a review pass. The planner brief lists the active triggers.
- Planner actions on finished work: `accept` gates and merges a failed or blocked task's branch as
  it is, without a retry. `compactDecisions` rewrites `decisions.md` into a shorter list. The brief
  shows the file's size and path.
- Messaging a running agent: a Message box in the details panel and `octoswarm steer`. Delivery
  goes through hooks on Claude Code and Codex. Other backends get it by interrupting and resuming
  the session, or at the end of the turn. Each message is delivered exactly once, also across a
  resume. See [docs/dashboard.md](docs/dashboard.md#messaging-a-running-agent).
- Managed agents: the `spawn`, `wait` and `status` coordination tools. A spawned child works on its
  own branch and merges into its caller's branch, which can't finish while it has open children.
  See [docs/coordination.md](docs/coordination.md#managed-agents).
- Agent graph: managed and in-process badges, a kind filter and counts such as "16 agents · 6
  managed · 10 in-process".
- Model pool: `workerPool` entries can be `backend:model` strings or objects with a description,
  and the planner picks a model per task by size and risk, recording why. A goal that names
  several models restricts the run to them. Agent cards show their model, the details panel shows
  "Why this model", and the result view breaks workers and cost down by model.
- Parallelism stats: peak concurrent agents and workers and tree depth, in the result view and
  `octoswarm status`. `pnpm bench:parallel` measures them on a scripted run with no API spend.

### Changed

- Planning passes run in the background. The scheduling loop used to await each pass, so a worker
  that finished during a pass did not start its gates until the pass ended, and no new tasks
  started. Now ready tasks keep dispatching and finished attempts gate and merge while the planner
  works; only one pass runs at a time, and triggers during a pass start a follow-up pass when it
  finishes. Ready work still waits when the pass is reading your feedback or answers. A finished
  plan applies in the merge queue, reconciled against the task table as it is now (`base`,
  `reconciled`, `stopping` on `plan_revised`). On a measured 21 h run (1000+ agents, 133 passes,
  median 1 min, p90 3 min), planners occupied 27% of up-minutes and workers that finished during a
  pass waited 8.5 h total before gating (113 over 60 s). See [planning in the background](docs/architecture.md#planning-in-the-background).
- No default concurrency limit: every ready task starts unless `concurrency` is set (it was 4).
- Gates run beside the scheduling loop and in parallel across tasks; merges and applying a finished
  plan share one serial queue. Ready tasks start while the planner re-plans.
- The planner brief says wall time matters and asks for the shortest critical path: independent
  units as parallel lanes, small tasks, a shared interface first, dependencies only on code a task
  needs, small overlaps accepted (a conflict costs one resolution task), the expected critical path
  in the summary, and no concurrency limit unless the goal sets one.
- Workers are told to fan out a task's independent pieces at once, to subagents or to managed
  agents (`spawn`) that can fan out again, and see the run's worker models so helpers can use the
  cheaper ones for small pieces. `spawn`'s `backendModel` is checked against the run's worker
  models, so a pool runner on any registered backend is accepted.

- Agent graph: compact agent cards with the backend's mark, a live "what it is doing" line and
  elapsed time; an orchestrator hub, a goal flag and an integration trunk with merge dots;
  subagents grouped in a collapsible container under their worker; focus on hover or selection;
  a layered, rank-aligned layout; a minimap on large runs; a richer legend.
- Agent graph: left-to-right or top-down layout, chosen in the toolbar and remembered.
- Agent graph on large runs: shared memory is one pill and one trunk to the orchestrator, with
  per-agent lines (and counts) only on hover or selection; messages, merges and memory are routed
  around cards and labels with arrowheads on node borders; bidirectional messages are one edge; a
  wide fan-out wraps into columns top down; the camera frames the orchestrator with the running
  agents and their neighbours instead of zooming into one card.
- "Running 1 task(s)" reads "Running 1 task".
- Animations: running agents' rings turn and live status dots pulse everywhere; each flow sends
  one packet along its edge, coloured by kind, with an arrival ripple. An Animations toggle turns
  motion off, and reduced-motion systems start with it off.
- A CLI under `~/.octoswarm/tools` is preferred over the one on `PATH` (after flags, environment
  variables and `backends.<id>.command`).
- `doctor` prints each backend's binary and version, the MCP servers its agents see, and warns when
  a model needs a newer CLI.

### Fixed

- A resumed run no longer replays as finished. `run_resumed` clears the earlier session's end time
  and finish reason and marks the orchestrator as running again. Before, status views showed
  "running 0.0 h" and a failed orchestrator node for the whole resumed session.
- An agent the hung-agent watchdog stopped shows as failed ("Stopped by the watchdog: no output for
  too long") instead of cancelled, also when an older log is replayed.
- The leftover auto-commit before gating no longer commits new symlinks, such as a `node_modules`
  link that slips past a `node_modules/` ignore pattern. What it commits, and what it leaves out,
  is logged as `leftovers_committed` and shown in the live log.
- Each agent's full brief is saved as `raw/<agent>.brief.md` in the run directory and referenced as
  `briefPath` on `agent_spawned`. The event log keeps a 20k clip, which now names the file.
- Less event-log noise: `heartbeat` is logged only when the running count or the quietest agent
  changes, or every 5 minutes (it was every 30 s, 11% of a long run's events). Live cost estimates
  are logged at most every 10 s per agent (was 2 s).
- A worker whose CLI process stays alive after its final result (seen with Claude Code `-p` after
  it stops a background command) is no longer left for the 20-minute hung-agent watchdog, then
  cancelled and retried. Once the final result arrives and no subagent or background command is
  open, the process is stopped after `recovery.resultGraceSeconds` (default 60) and the result
  counts, so continuations and the merge proceed normally. Applies to Claude Code, Codex, Cursor
  and Gemini CLI; logged as `agent_lingered`.
- An attempt that ends early (watchdog stop, timeout, failure or over budget) but committed work
  and wrote a handoff is gated and merged instead of retried from scratch; it is logged as
  `attempt_salvaged`, marked "merged with caveats" in the plan and noted in memory for the
  planner. A gate failure still retries, with a reason that says how the attempt ended.
- A retry's brief no longer says the previous attempt "ended after going quiet before finishing"
  with "Its last activity: Stopped by orchestrator". It says how the attempt ended (watchdog,
  interrupted, stopped, failed with its error), quotes the agent's last message, and warns not to
  redo work its handoff already records.
- Long goals and plans no longer starve decisions and facts out of briefs. In the GHOSTLINE run, a
  7.2k goal and a 10.4k plan left 0.7k of the 24k memory budget for 26.5k of decisions, and the
  planner's own plan-r2 decisions were dropped. Each memory section now has a guaranteed share,
  with unused space passed on. Decisions and other lists keep the latest entries plus the ones
  related to the task (its dependencies, planner decisions, shared keywords). The plan in briefs
  lists only open tasks, with done and cancelled tasks summarized in one line each.
- When a brief's memory is cut, the run log warns, the `memory_read` slices record the full size
  and the number of entries left out, and the agent's Memory tab shows "cut: X of Y".
- Codex agents can call the coordination tools again. `codex exec` runs with approval policy
  "never", so every coordination call failed with "MCP tool call requires approval"; the
  coordination server's tools are now pre-approved (only that server).
- Replays no longer flicker: nodes keep their identity across steps, enter animations run only
  for new nodes, steps fold only new events and the view stops chasing every step.

## [0.1.0]

First public release.

### Core

- Planner and workers run in their native agent CLIs; any role can use any backend and model,
  chosen by flag, config or the planner from what `doctor` finds.
- One git worktree and branch per task, gates (`has-commits`, `command`), serial `--no-ff` merges
  into an integration branch, and a fast-forward of your branch when the goal is met.
- Shared memory (goal, plan, decisions, facts, notes, handoffs) on an orphan branch per run.
- Crash safety: fsync'd append-only event log, atomic snapshots, run lock, work-in-progress
  snapshots under `refs/octoswarm/wip/`, session continuation on resume, idempotent re-merges and
  a chaos test that kills the orchestrator at random points.
- `doctor` with model probes and a per-backend sandbox check; `runs`, `status`, `result`, `clean`,
  `prompts`, `export-otel`.
- Editable planner and worker prompt templates per repository.
- Tracker UI: agent graph, task plan, timeline, memory, agent details, live logs, replay.

### Added

- Gemini CLI and OpenCode backends, and a reworked Cursor adapter.
- Tracker redesign.
- Coordination toolkit: an optional message box and leases for agents over MCP, with commit
  enforcement and tracker views.
- Answering blockers and open questions from the CLI (`blockers`, `answer`) and the tracker.
- `backends.codex.sandbox: "bypass"` for hosts where Codex's bubblewrap sandbox cannot start.
- Projects dashboard, `octoswarm serve`: every project on a machine, a tree sidebar, a graph split
  view and loop folders.
- Decisions are separated from notes: only real questions with options are shown as needing you.
- The goal in the tracker: run titles, a Goal node and panel, and run sections in the tree.
- Subagents cut off by their parent's exit are labelled `cut_off`, and the parent's session is
  resumed to finish their work (`recovery.maxContinuations`); Claude Code background tasks run in
  the foreground by default (`backends.claude-code.backgroundTasks`); `scripts/deploy-remote.sh`
  for verified deploys with rollback.
- Cursor backend rework: brief on stdin, `--trust`, session resume, Task subagents in the tracker,
  token usage priced from `pricing`, the account's model list in `doctor`, and an optional
  `backends.cursor.sandbox`.
- `--host` and `--read-only` (and `OCTOSWARM_HOST`, `OCTOSWARM_PORT`, `OCTOSWARM_READ_ONLY`,
  `OCTOSWARM_CODEX_SANDBOX`) for running the tracker in containers and on servers.
- Docker images: a read-only dashboard image and a `full` image with Claude Code and Codex, plus a
  Compose example.
- npm packaging (`npx octoswarm`, `npm install -g octoswarm`), project documentation, contribution
  guidelines, and CI and release workflows.

### Changed

- No default plan revision cap: `maxPlanRevisions` is opt-in like every other run limit.
- The tracker stops on SIGTERM as well as SIGINT.

### Fixed

- Wall time and status line for resumed runs in the projects dashboard.
- Fail fast on unusable sandboxes and missing git identity; clearer Ctrl-C logging, status titles,
  temp directory cleanup, disk space checks and final cost.
- A resumed backend session's cost is counted once, and older logs are corrected when displayed.
- Work-in-progress snapshots and new memory branches no longer fail where git has no identity
  configured.

[Unreleased]: https://github.com/hileamlakB/octoswarm/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/hileamlakB/octoswarm/releases/tag/v0.1.0
