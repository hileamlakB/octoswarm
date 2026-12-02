# Machine resources

A run with many agents can use more memory or processes than the machine has, for example when a
dozen workers each open Blender. Octoswarm watches the real limits the run lives under and adapts
to them: it holds new work back while the machine is full and starts it again when there is room.
It never stops a running agent for resources, and there are no budgets to tune. What it does stop
is a [runaway](#runaway-processes): a heavy command or tool that grows far past what one command
should use, runs past its time limit, or hangs while memory is short.

## What is measured

Every `resources.sampleSeconds` (5 by default) the orchestrator reads:

- **On Linux with cgroup v2**: the cgroup the run is in, and every level above it. The level with
  the smallest finite `memory.max` (or `memory.high`) is the binding one, for example a systemd
  slice the run was started in. Memory used is the working set, what the kernel cannot drop:
  `memory.current` minus the page cache on the file LRU lists (`active_file` and `inactive_file`
  in `memory.stat`) and reclaimable slab (`slab_reclaimable`), plus dirty and writeback file pages
  (`file_dirty`, `file_writeback`), which must be written before they can go. What is left is
  anonymous memory, shmem/tmpfs, kernel stacks, page tables, unreclaimable slab and the like.
  This is the cgroup counterpart of `MemAvailable`, which also treats file LRU pages and
  reclaimable slab as available. Active page cache (git objects, assets, build outputs read over
  and over) is reclaimable too, so it does not count; if evicting it does cost something, the
  refaults show up as memory pressure, below. It also reads memory and CPU pressure (PSI
  `avg10`), `pids.current` against the smallest `pids.max`, the CPU quota from `cpu.max`, and
  `oom_kill` from `memory.events`.
- **On Linux without a cgroup limit**: `/proc/meminfo` (`MemTotal` minus `MemAvailable`, or on
  kernels before 3.14 the same estimate from `MemFree`, file LRU pages and `SReclaimable`),
  `/proc/pressure/memory`, the number of processes against `pid_max`, `threads-max` and the
  process limit, and `oom_kill` from `/proc/vmstat`.
- **On macOS**: total memory against what `vm_stat` reports as free, inactive, purgeable and
  speculative.
- **Everywhere**: free space (`statfs` `f_bavail`, what the run's user can still write) on each
  filesystem holding the repository, the run's worktrees, the run directory and any
  `resources.disk.paths`, one reading per device.

The numbers are recorded as `resource_status` events: on a level change, when they move (at most
every 30 seconds), and at least every 5 minutes.

## Pressure levels

| Level | When | What happens |
| --- | --- | --- |
| ok | Below the soft mark | Agents, tasks and spawns start as usual. |
| soft | Memory at `softPercent` (80%), memory pressure at `memoryPressure` (20% of the last 10 s stalled), or processes at `processSoftPercent` (80%) | New tasks and managed spawns are queued, never failed. One agent still starts when nothing of the run is running. |
| hard | Full memory stalls at `memoryPressureFull` (10%); memory at `hardPercent` (90%) while tasks stall (memory pressure at a fifth of `memoryPressure`, 4%); memory at the ceiling halfway from `hardPercent` to 100 (95%), stalls or not; or processes at `processHardPercent` (90%) | Also nothing new starts, heavy commands wait for a slot, and the agents with the largest process trees (`heavy.notifyHeaviest`, 5) are asked by message not to start more heavy processes. |

Memory pressure (PSI) is what reclaim actually costs, so it counts on its own: stalls raise the
level even when the working set is small, and a large working set with no stalls holds new agents
but blocks heavy commands only near the ceiling. Levels come down with hysteresis: from hard to
soft once no hard condition holds with 5 points to spare, and back to ok only below
`resumePercent` (72%) with pressure stalls and processes well below their marks. Each change is a `resource_admission` event; the planner is never held back, so
the run keeps planning while it waits.

A caller whose turn ended and who only waits for its managed agents holds no process, so it does
not count as running when admission is decided: its queued spawns can start.

### Disk space

Builds, caches and exports in many worktrees can fill a disk in minutes, and a full disk stops
everything: git, the agents' tools and the run's own event log. Free disk space has a level of its
own, and the run's level is the worse of memory and disk. The floor is `disk.minFreeGB` (5) or
`disk.minFreePercent` (2) of the filesystem, whichever is larger: about 12 GB on a 581 GB disk,
40 GB on a 2 TB one. The defaults only catch a disk that is nearly full; on a dedicated run host
whose builds and exports are large, raise `minFreeGB` (say to 60) so the run backs off while there
is still room to clean up.

| Level | When | What happens |
| --- | --- | --- |
| soft | Under the floor on any watched filesystem | New tasks and spawns queue as above, and heavy commands start one at a time. |
| hard | Under half the floor | Heavy commands and merge checks wait for a slot too. |

Each level clears only with a quarter of its mark to spare (back to ok at 1.25 floors free on every
watched filesystem), so a cleanup that frees a little does not flap admission. Running agents are
never stopped for disk; warnings ask them to delete build outputs, exports and caches they no
longer need, and the planner is told to fan out less on large-output work. When a filesystem
falls under its floor the orchestrator also runs a prune pass at once, removing abandoned
attempts' and merged tasks' worktrees (see [pruning](configuration.md#pruning-abandoned-attempts));
`octoswarm prune` does the same by hand.

## Heavy commands

Blender, Godot, ffmpeg and other heavy commands can each use gigabytes. `resources.heavy`
sends them through a shared queue:

- For every name in `heavy.commands` found on `PATH`, the run writes a small POSIX shell shim to
  `<run>/heavy/bin/` and puts that directory first on every agent's `PATH`. Agents run
  `blender ...` as usual.
- The shim asks the orchestrator for a slot over loopback HTTP, authenticated with a token in a
  `0600` file in the run directory. Slots are first come, first served. A command starts when the
  level is not hard and either nothing heavy is running, or tasks are not stalling on memory
  (PSI `some` below `memoryPressure`) and the working set plus the growth the running ones are
  still expected to have plus this command's expected peak stays under the soft mark.
- A command's expected peak is the 80th percentile of its last 6 measured peaks (the second
  largest of 6), so one outlier does not hold it up and a change in how much it uses shows within
  a few runs. Peaks are the anonymous RSS of the command's process tree, sampled with the other
  numbers; mapped files are page cache and left out. Before a command has run, its estimate is
  `heavy.defaultEstimateMB` (2048). Peaks live in the orchestrator's memory only, so a restart
  starts every command from the default again.
- Agents' commands are learned by name (`godot`, `blender`). Command gates are learned by their
  identity: the gate's command (and shard count), shown as `merge check: <name> #<hash>`. A gate
  whose command changes is a new identity and starts from the default, instead of reusing what a
  different check used. A peak counts the command's process tree plus the containers attributed
  to it (see [runaway processes](#runaway-processes)); a container that is neither labelled nor
  started with `docker run --name` from the tree shows up in the working set only.
- While it waits the shim prints `octoswarm: waiting for memory before starting blender ...`
  every couple of minutes. When the command exits, its exit code is passed through. Exit code
  137 (SIGKILL, usually the OOM killer) adds a note saying so.
- A shim waits at most `heavy.maxWaitSeconds` (200) so the agent's tool call returns before its
  prompt cache expires (5 minutes). Then it exits with code 75 without running the command and
  prints `octoswarm: queued: godot did not run (exit code 75) after waiting 200 s for memory.
  Position 2 of 3, about 4 min to go; ...` with how to retry. The estimate comes from the median
  run time of the commands running and of those ahead; it says "no estimate yet" until they have
  run once, or while nothing heavy is running.
- Its place in line is kept. An agent's shim (one with `OCTOSWARM_AGENT_ID` set) has a ticket: a
  checksum of the working directory, the command and its arguments. Rerunning the same command
  from the same directory picks up the same ticket and the same place. A place whose shim is gone
  (it gave up, or its tool call's timeout killed it) is kept for 10 minutes, or three waits if
  that is longer; slots that free meanwhile go to the next command that is waiting, and the
  returning command is still first for the one after. Commands run by something other than an
  agent have no ticket and leave the line when they give up.
- `OCTOSWARM_HEAVY_MAX_WAIT=<seconds>` overrides the wait for one command; `0` waits as long as
  it takes, for a command started in the background. `heavy.maxWaitSeconds: 0` makes that the
  default for every command.
- The shim fails open: without curl, without the token file, or when the orchestrator does not
  answer, it runs the real command at once. Nested heavy commands inside a granted one do not
  queue again.
- `octoswarm-heavy <command> [args...]` runs any other command through a slot the same way.
- With `heavy.gates` (on by default), command gates (merge and completion checks) take a slot too.
  Checks of tasks on the run's priority list go first, in its order. At most `heavy.maxGates`
  checks hold slots at once; a check waiting for that limit does not hold up agents' commands
  behind it. By default (`"auto"`) the limit starts at `heavy.minGates` (a quarter of the cores, at
  least 2) and adapts: each `heavy.gateStepSeconds` (60) it admits one more check while checks
  wait, pressure is ok and the 1-minute load is under `heavy.gateCpuPercent` (85) of the cores,
  and one fewer (never under the floor) while the load is over it. Running checks are never
  stopped; memory still has to fit for each one. An explicit `heavy.minGates` is also a guarantee:
  while fewer checks than that hold slots (and `maxGates` allows), a check starts whenever the
  memory it would use is really free (level ok, no memory stall, disk not low, and the working set
  plus its own estimate under the soft mark), even when the growth other heavy commands are still
  expected to have would not fit, and even past an agent's command that is first in line but does
  not fit. A number fixes the limit. These four settings are
  read again when the config file changes, so a live run picks them up without a restart.
  `resource_status` events, `headroom` and the `resources:` line of `octoswarm status` show
  checks running, waiting and the current limit.
- **Promotion, integration and completion checks go first.** The `mergeInQueue` promotion is what
  advances the base branch and lets the run complete, and integration and completion checks gate
  it, so these checks are first in line for a slot: ahead of prioritized merge checks and of
  agents' heavy commands (Godot imports and exports, renders) that queued earlier. They also have a
  floor of their own, whether or not `heavy.minGates` is set and whatever `maxGates` merge checks
  hold. One starts whenever the working set plus its own estimate fits under the soft mark (not
  past the hard mark, no memory stall, disk not low), even when the growth of running commands
  would not fit, and even past an agent's command that does not fit. While one waits, the commands
  behind it wait too, so smaller commands do not keep taking the memory it needs. Integration and
  promotion checks still run one at a time in their own lane.
- **Starvation.** If such a check has waited `heavy.starvedGateMinutes` (10) while memory in use
  plus its estimate stays over the soft mark, no new agent heavy command starts until the check
  does, even when one would fit, for example while the check waits for the integration lane.
  Running commands are not stopped. A `promotion_starved` event with `phase: "paused"` records the
  check, how long it waited, memory in use, the soft mark, the limit, the check's estimate and the
  agents' commands running and waiting. It shows as a warning in the run log. Another with
  `phase: "resumed"` follows once the check starts (or stops waiting, when the run stops). `0` turns this off.

A slot held by a shim that died (killed by a tool timeout, say) is freed when the shim and its
command are gone. A waiting shim that died keeps its place as above when it had a ticket.

## Runaway processes

Admission decides what may start; `resources.reaper` (on by default) watches what is running, at
every sample (at least every 10 seconds). It judges two kinds of subject.

**Heavy commands** an agent runs through a shim (or `octoswarm-heavy`). One is a runaway when it:

- uses more than `heavy.maxCommandGB`, its processes and containers together. The default is an
  eighth of the memory limit, or half of it up to 8 GB on small machines (8 GB on 16 to 64 GB,
  27 GB under a 214 GB limit);
- runs longer than `heavy.maxCommandMinutes`. The default is five times its typical run, at least
  30 minutes, and 120 minutes before one run has finished;
- makes no CPU progress (under 1% of one core) for `reaper.hungMinutes` (10) while memory is under
  pressure (past the soft level, or tasks stalling on memory). A command blocked in uninterruptible
  I/O counts; one that is busy does not, and nothing is hung while memory is fine;
- uses more than `reaper.estimateFactor` (2) times its learned estimate, and at least 1 GB, while
  pressure is severe: the working set at 95% of `memory.high` (or the hard level) for
  `reaper.pressureGraceMinutes` (2). Only after the command has been measured once, and only the
  largest such command per check, so the machine gets a moment to recover before the next.

**Agents' other tools.** When one agent's processes and containers together use more than
`reaper.maxAgentGB` (1.5 times the heavy command limit by default), its largest tool is stopped:
the largest process tree under the agent's CLI, a heavy command, or an attributed container. The
CLI itself is never stopped. A tool is also stopped when it stays in uninterruptible sleep with no
CPU progress for `hungMinutes` while memory is under pressure; an idle dev server or a `sleep` is
in ordinary sleep and stays.

**Never stopped here:** command gates (merge and promotion checks) and other checks holding slots.
They are measured like heavy commands, and their peaks feed their estimates, but only their own
timeout stops them (with SIGKILL and `docker rm -f`), as before.

**Under severe pressure** runaways are stopped largest first, one after the other, rather than
all at once.

**How memory is attributed.** Without per-agent cgroups (see Hosts below), memory is the anonymous
RSS of every process in the subject's tree, found by the markers every agent, gate and heavy
command carries (`OCTOSWARM_OWNER`, and `OCTOSWARM_HEAVY_ID` for a heavy command's processes),
plus the working set of its containers. A container whose `octoswarm.run` label is this run's
belongs to:

1. the heavy command named by its `octoswarm.heavy` label;
2. else, by its `octoswarm.owner` label: a gate, or the agent's only running heavy command, or the
   agent itself as a tool of its own;
3. else (or without labels), the owner of a process that started it with
   `docker run --name <name>`.

Wrappers that start containers (an export script that runs Godot in docker, say) should label
them, so the container's memory counts against the command that asked for it rather than against
nothing:

```sh
docker run --label octoswarm.run="$OCTOSWARM_RUN_ID" \
  --label octoswarm.owner="$OCTOSWARM_OWNER" \
  --label octoswarm.heavy="$OCTOSWARM_HEAVY_ID" ...
```

The variables are set in every agent's and gate's environment and inherited by everything they
start; `OCTOSWARM_HEAVY_ID` only inside a heavy command, and an empty label is ignored. On Linux a
container's memory is its cgroup's working set (`memory.current` minus inactive file pages), its
CPU `cpu.stat`, and its processes are checked for uninterruptible sleep; elsewhere the numbers come
from `docker stats`. Docker that is missing, denied or does not answer turns this off for the run,
like `processes.docker`, which also turns it off.

**Stopping.** The subject's processes get SIGTERM, then SIGKILL after `processes.graceSeconds`;
its containers get `docker stop -t 10`, then `docker kill`. Then:

- A heavy command's shim prints the reason and exits 137 (or the command's own code), so the
  agent's tool call fails with `octoswarm: killed by Octoswarm: godot used 16.0 GB, over the
  8.0 GB limit for one heavy command (resources.heavy.maxCommandGB). Don't run it again unchanged:
  ...`. A command stuck in the kernel that survives SIGKILL is left behind: the shim gets SIGUSR1
  and returns at once with the same message. A tool call that waits for the end of its output
  stream rather than for the shim can still wait on such a process until the kernel lets go.
- The agent gets an inbox message, "Octoswarm stopped godot", with the same reason and a note
  that its tool call failed because of this, not because of its change.
- A `process_reaped` event records the owner, agent, task, name, reason, memory used and the
  limit, how long it ran, the pressure, the message, and how many processes and containers were
  stopped. It shows in the run log as a warning, and `octoswarm status` lists the last three under
  `runaways:` (`status --json` has them under `runaways`).
- A stopped command's peak still counts toward its estimate, so admission expects it to be large
  next time.
- An agent that runs the same command again unchanged (same directory, executable and arguments:
  its shim's ticket) after it was stopped `reaper.maxRepeats` times (2) is refused: the shim
  prints `octoswarm: refused: godot did not run. Octoswarm stopped this exact command ... 2 times;
  the last time: ...` and exits 77 without running it. Changing an argument or the directory runs
  it as usual, and one run of the command that ends on its own forgets its stops. `0` never
  refuses. The task keeps its own count too, so a later attempt of the same task is refused the
  same way; see [repeated runaways](#repeated-runaways).

The same subject is not judged again while its processes are going away.

### Repeated runaways

A command is the same when it runs in the same task (an agent's later attempts share it) with the
same arguments from the same directory: the shim's ticket, a checksum of those, gives every
`process_reaped` a `signature` and a `repeat` count. The count lives in the event log, so it
survives a resume and a new attempt by another agent. Once a signature has been stopped
`reaper.maxRepeats` times (2) since one of its runs last ended on its own:

- the stop's message tells the agent the next unchanged run will be refused;
- the next request for that slot is refused: the shim prints
  `octoswarm: refused: godot was stopped 2 times in this task running exactly this command (most memory: 7.7 GB) ...`
  with what to change (smaller inputs, fewer threads or parallel jobs, a lighter mode, smaller
  steps, or `BLOCKED.md`) and exits with code **77** without running it. The same agent's own
  repeats get the message above, with the last reason. Either way a `heavy_refused` event is logged;
- the planner hears once per signature, with the peak memory and the task's total runaway stops,
  and is asked to re-scope or cancel the task instead of retrying it.

Changing anything about the command (an argument, the directory) runs it again. Estimates are
learned per task too (`godot@task-a`, falling back to `godot`), so one task's heavy exports don't
make every other task's quick `godot --check` wait for room it does not need.

### Admission by measured footprints

Pressure levels alone admit agents until memory is already short. With `resources.admission.fit`
(on), the reaper's measurements are used: each agent's processes and containers, without its heavy
commands (which wait for heavy slots of their own), are its footprint. The typical footprint is the
80th percentile of the peaks of the last 24 finished agents (the largest running one until three
have finished). A second or later agent starts only while the working set, plus what running agents
are still expected to grow into (typical peak less what each uses now), plus one typical peak,
stays under the soft mark. The first agent always starts at level ok. The planner's resource note
says when agents wait for this.

With `resources.admission.adaptive` (on), runaway stops under memory pressure also lower the worker
limit: at `reapsPerHour` (6, measured over 30 minutes) or a kernel OOM kill, it steps down to three
quarters of the agents running, never below `minAgents` (2), at most once per `stepMinutes` (10).
Runaways stopped with no memory pressure (a timeout, a hung command, or one command over its own
memory limit while the host has room) do not count. Once memory is under `resumePercent` with no
runaway under pressure for 30 minutes, the limit doubles each step and stops binding once it reaches
the configured or chosen concurrency. Turning `adaptive` off also drops a limit it set earlier. Each step is a
`concurrency_adjusted` event; `status` shows a lowered limit under `health:`.

## Leftover processes

Agent CLIs run tools in process groups of their own (Claude Code gives each Bash call one), so
stopping a CLI leaves Blender, Godot, ffmpeg or a dev server running, reparented to init and
still holding memory and heavy slots. When an attempt ends (done, failed, stopped, timed out or
killed by the OOM killer), Octoswarm stops everything it started:

- Every agent and gate command gets `OCTOSWARM_RUN_ID` and `OCTOSWARM_OWNER` (the agent id, or
  `gate:<task>:<id>`) in its environment, which everything it starts inherits. The members of an
  owner are the processes stamped for it, the live descendants and process groups of its CLI
  processes, and processes seen in its tree by a snapshot every 5 seconds (which covers a tool
  that detached and lost its parent before the attempt ended), plus their descendants.
- A process stamped for another owner is never followed into, and the orchestrator and its
  ancestors are never touched. Pids are matched with their start time, so a reused pid is left
  alone. Other users' processes cannot be signalled and are not counted.
- Members get SIGTERM, then SIGKILL for whatever is still alive after `processes.graceSeconds`
  (10). The attempt's heavy slots and queued slot requests are released.
- Containers are removed with `docker rm -f` when a member started them with `docker run --name`,
  or when they carry the labels `octoswarm.run` and `octoswarm.owner`. A gate or tool that starts
  detached containers should label them:
  `docker run --label octoswarm.run="$OCTOSWARM_RUN_ID" --label octoswarm.owner="$OCTOSWARM_OWNER" ...`.
  Where the run's user may not use docker, nothing is removed directly; a container started in
  the foreground still goes when its client gets SIGTERM (`--rm` and docker's signal proxy, or the
  gate's own trap).
- A `processes_reaped` event records the count, how many needed SIGKILL, the heaviest by memory,
  the memory they held and the containers removed. It shows in the agent's trace as "Cleaned up"
  and in the run log as a warning.

**When an attempt is over.** Everything within one attempt shares its tools: continuation passes,
steering interrupts that resume the session, waits for managed agents and context resets. Tools
are reaped only after the attempt's last pass, before the attempt is recorded as finished, so a
task's next attempt never starts while the previous one's tools are being stopped. A later
attempt that resumes the same session (after an OOM kill, say) is a new CLI with no handle on the
old tools, so they are reaped rather than left to double the memory. A tool an agent detached on
purpose (a long render) is reaped too: the attempt that wanted its output is over.

**Command gates** run in a process group of their own. A gate that times out has its whole tree
stopped with the same grace, and whatever a passing or failing gate left running is stopped when
it returns.

**Kill guard.** An agent that stops "its" test run with `pkill -f run-tests.sh` or `killall node`
also hits matching processes it did not start: other agents' tools and Octoswarm's own merge and
promotion checks, which then fail with exit 143. So agents get a `pkill` and a `killall` of
Octoswarm's own first on their `PATH` (`processes.guardKills`, default on; not on Windows). They
take the usual arguments, find the matches with `pgrep`, and signal only the caller's own:

- Never the orchestrator, and never a member of a running command gate's process group. Gates are
  listed in `<run dir>/kill-guard/protected` while they run, so this holds on every host.
- On Linux, where `/proc/<pid>/environ` is readable, only processes stamped with the caller's
  `OCTOSWARM_OWNER`. Other agents' processes and other runs' gates are left alone too.
- On macOS, processes whose environment `ps -E` shows are judged the same way. A process stamped for
  a different owner is left alone, and an unstamped one (another program of the user's) is signalled
  as the real `pkill` would. A system binary whose environment `ps -E` cannot show is
  signalled unless it is in a gate's group.

The wrapper prints how many matching processes it left alone to stderr, and exits 0 if it signalled
any, otherwise 1, as `pkill` does. Without `OCTOSWARM_OWNER` (outside an agent) it runs the real
command unchanged.

It does not cover `/usr/bin/pkill` or `/usr/bin/killall` called by full path, `kill <pid>` with a
raw pid, `kill -- -<pgid>`, `docker kill` or `docker rm -f` of a gate's containers, gate processes
that left their process group with `setsid`, or a command run under `env -i` (no
`OCTOSWARM_OWNER`, so it passes through). A gate killed anyway by a signal Octoswarm did not send is
run again (see [gate kills](configuration.md#quality-gates)). The worker template tells agents to
stop only the PIDs they started.

**Resume.** When a run resumes after a crash, nothing of the new session is running yet, so every
process still stamped with the run's id is an orphan; each owner's are stopped the same way, and
the "Resumed run" log line counts them.

**Hosts.** On Linux the markers are read from `/proc/<pid>/environ`. On macOS they come from
`ps -E`, which does not show the environment of system binaries such as `/bin/sleep`; there the
process groups and snapshots find them, but a system binary that detached and lost its parent
between two snapshots is missed. Per-agent cgroups would track trees without markers, but they need
a delegated cgroup subtree or a systemd user manager, which a service user under a root-owned
slice usually lacks; the markers work wherever the run does. Runaway memory is attributed the same
way, so a process that dropped `OCTOSWARM_OWNER` (`env -i`) and left the tree is not counted.

## Telling agents

- `spawn`, `wait` and `status` results include `headroom`: memory used of the limit, processes,
  free disk space on the tightest watched filesystem, CPU load, running agents, queued tasks and spawns, whether admission is paused, and heavy
  commands running or waiting. A spawn that has to wait says `queued`.
- The `headroom` coordination tool returns the same at any time, and `inbox` adds a `resources`
  line while the machine is near its limits.
- Near or past the soft mark agents get a warning such as: "Machine at 86% memory (49/57 GB),
  2,900 of 240,000 processes; new spawns are queued until usage drops. Prefer finishing your
  current work or doing it sequentially." New worker briefs carry it too, and the worker template
  explains the shims.
- Each planning pass gets a "Machine resources now" section: memory, CPU, processes, admission,
  queued work, heavy commands and OOM kills, with advice to fan out less while memory is tight.

## OOM kills

New `oom_kill` counts are recorded as `resource_oom_kill` events, naming the heavy commands that
died by SIGKILL around then. The run continues. When the kernel kills an agent's own CLI, the
task goes back to the queue and its next attempt resumes the same session once admission allows
(twice per task at most; after that it counts as a failed attempt).

## Dashboard

While a run is running, its header shows memory against the limit (free disk space instead while
that is what holds new agents), amber while new agents wait and red at the hard mark. Hover it for
memory, swap, pressure, CPU, processes, free space per filesystem, queued work, heavy commands and
OOM kills. `octoswarm status` prints the same memory, disk and admission on a `resources:` line. The timeline marks pauses and resumes with dotted lines and OOM kills
with solid red ones.

## Configuration

```json
{
  "resources": {
    "softPercent": 80,
    "hardPercent": 90,
    "resumePercent": 72,
    "heavy": { "commands": ["blender", "godot", "godot4", "ffmpeg"], "defaultEstimateMB": 2048 },
    "disk": { "minFreeGB": 60, "minFreePercent": 2 }
  }
}
```

Every key is listed under [machine resources](configuration.md#machine-resources).
`"resources": false` turns all of it off.

Swap gives the kernel room to page out idle memory instead of killing a process when the run
spikes. On a host without swap, a swapfile with a low `vm.swappiness` (10) is a cheap safety net.
