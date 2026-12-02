# Tracker and dashboard

Octoswarm has one web UI in two modes:

- the **tracker** shows one repository's runs, live or replayed: which agents started which, what
  each was told and returned, the task plan, a timeline, shared memory, messages and leases;
- the **projects dashboard** (`octoswarm serve`) shows every project on a machine, with the same
  run views inside it.

Both read the append-only event log (`.octoswarm/runs/<run>/events.jsonl`) and fold it with the
same reducer the orchestrator uses, so what you see is exactly what the run recorded. Neither
needs a database.

- [Opening the tracker](#opening-the-tracker)
- [Run views](#run-views)
- [Needs you: answering from the UI](#needs-you-answering-from-the-ui)
- [Projects dashboard](#projects-dashboard)
- [Starting and controlling runs](#starting-and-controlling-runs)
- [The simulated demo](#the-simulated-demo)
- [OpenTelemetry export](#opentelemetry-export)

## Opening the tracker

```sh
octoswarm run "<goal>"          # starts a tracker on http://127.0.0.1:4317 (--open opens it)
octoswarm ui                    # this repository's runs, live
octoswarm replay <run-dir>      # one recorded run, read-only, with a scrubber
octoswarm serve                 # every project on this machine, port 4318
```

The tracker binds to `127.0.0.1` by default. To reach it from another machine, use an SSH tunnel;
in a container, bind `0.0.0.0` and publish the port on the host's loopback. See
[deployment](deployment.md) and [security](security.md#the-tracker-and-dashboard).

## Run views

![Agent graph of a real run](screenshots/real-overview.png)

*A real run: GHOSTLINE, a browser stealth shooter built by 34 agents (planners, 18 Claude Code
workers and their subagents) over ten hours. The camera frames the orchestrator, the running
worker and its neighbours.*

- **Goal.** The goal node at the root of the graph, and the Goal section: the full goal, its
  settings and every plan revision with its trigger.
- **Inbox.** Messages agents sent you with `message_human`; see [Inbox](#inbox-messages-from-agents).
- **Requests.** Resources agents asked you for; see [Requests](#requests-resources-agents-need).
- **Agents.** The agent graph: orchestrator, planners, workers and their native subagents, with
  status, backend, model, tokens and cost. Coordination messages are drawn as directed arrows,
  coloured by who sent them (agents in teal, planner forwards in amber). Hover one for its latest
  messages and their status; click it to open that conversation. **Messages only** fades
  everything else.
  Click an agent for its details: activity, the brief it was given, the memory slices it read,
  its result, files changed and a live log. A ⑂ on an agent's context chip marks a
  [forked start](forking.md); the cost chip's tooltip, the panel and the page header show the
  share of input read from the prompt cache and what first requests cost.
- **Tasks.** The task DAG with dependencies and state. A panel shows the plan's shape: the
  critical path against total work (in planned size units), the width, the parallelism and how
  many edges look unneeded. Tasks and edges on the critical path are emphasized, edges with no
  technical need are dashed in amber, and hovering an edge shows its kind and the planner's
  reason. The Goal view's plan revisions show how each revision changed parallelism and width,
  including what the plan critic changed.
- **Timeline.** Every agent as a bar, with resumes, checkpoints, interrupted attempts and your
  answers marked. A dot above a bar is a message that agent sent; click it to open it. Dotted
  lines mark where new agents were held for memory and released again, solid red ones OOM kills
  ([machine resources](resources.md)).
- **Queue.** The pipeline from plan to the base branch, stage by stage, with every promotion.
  Open [run-health](configuration.md#run-health) findings are listed first (red when critical),
  then the fix-first hold and held merges, and a red promotion shows each failing test's
  classification and fix task. While a finding is open, the run header shows a badge with the
  worst one; click it to open the Queue view.
- **Memory.** The shared memory files as the run built them.
- **Messages.** Every message in the run in one list: task briefs and handoffs, agent mail,
  your messages and feedback, planner forwards and system notices (shared decisions are one
  filter away). Each row says when, who to whom, what kind, the subject and how far it got
  ("Read after 9s", "Planner read it after 4h 47m", "Never read", "Not sent"). Expand a row for
  the full text and what happened next: who read it, the reply, the plan revision that acted on
  it, the task it created. Filter by type, agent or conversation, search, show the sender and
  recipients on the graph, or replay from that moment. An agent's details panel has the same
  list for that agent under **Messages**.
- **Locks.** Leases with holder, target, mode and time to expiry (see [coordination](coordination.md)).
- **Gallery.** Every screenshot, video and report agents attached, filterable by kind, agent,
  task and milestone. Click one for the viewer: zoom and pan for images, a player for videos,
  reports rendered with their screenshots, arrow keys to step through. The same media appears
  inline in each agent's trace where it was recorded, and in the agent's Media tab; agent cards
  in the graph show a count, with a dot while some are unseen (see
  [configuration](configuration.md#artifacts)).
- **Result.** Outcome, where the code landed, merged tasks, how to run it, decisions left for you
  and the choices the planner made with their reasons.

A run opens at its latest state: the tracker folds `events.jsonl` once, keeps the result up to date
as the log grows and sends the browser a snapshot, then only the events after it. Each agent's
latest steps come with the snapshot; its details panel fetches the full trace and brief.

Every view can be replayed: the scrubber at the bottom jumps to any point. The tracker folds to it
from the nearest checkpoint (kept as the log is read), short steps forward fold locally, and playing
fetches the next events in chunks, so a run of any length scrubs without stepping through it.

### The agent graph

| | |
| --- | --- |
| ![Agent graph, left to right, simulated demo](screenshots/graph.png) | ![Agent graph, top down, simulated demo](screenshots/graph-tb-light.png) |
| Left to right (simulated) | Top down (simulated) |

- **Cards.** Each agent is a card with its backend's mark in a ring, its title (the full title on
  hover) and one line saying what it is doing now, taken from its latest tool call or activity:
  "Editing src/server/watch.ts", "Running npm test", "Messaging the reviewer", "Thinking". A
  running worker shows its elapsed time. While a long response streams in, the line says what is
  being written, for how long and how many tokens so far ("Writing plan · 4m 12s · 18k tokens",
  "Thinking · 40s", "Writing a file · 15s"), the details panel adds when output last arrived, and
  a stream that stops moving for a minute adds "quiet 1m 05s". A tool call running for more than
  30 seconds shows its elapsed time ("Running npm test · 2m 10s"). Claude Code and Cursor stream
  the text and token counts; Codex reports only that its model is working ("Thinking"). A small chip on the card's edge names its model
  (backend and full id on hover). Cost is on hover; the details panel adds the model and the
  planner's reason for choosing it ("Why this model"). When the run allows several worker models,
  the result view lists them with their descriptions and each model's workers and cost; its
  Efficiency section shows the most agents and workers that ran at once and how deep the tree got. The
  orchestrator is a small round hub with its name above it (beside it, top down), the goal a flag
  at the root and the integration branch a trunk with one dot per merge (red for a conflict).
- **Status.** A running agent's ring turns and its status dot pulses softly, here and everywhere
  else a live status appears (sidebar, project and run rows, run header, task list, split view).
  Done shows a check, failed is red, blocked amber with a "!", and cut off (stopped when its
  parent finished) grey and dashed. Static states do not animate.
- **Flows.** Each event sends one packet along its edge in the direction the information went: a
  brief from parent to child (accent), a result back to the parent (green), a message along a
  dotted arc (blue) and a merge into the trunk (trunk colour). The edge brightens under the packet
  and the target ripples when it arrives. Bursts on one edge become one packet with a count; idle
  edges stay thin and still.
- **Edges.** Edges meet nodes at their borders with the arrowhead on the border. Messages,
  dependencies, merges and memory are routed in right angles around cards and labels, and edges
  heading the same way share a lane. Messages both ways between two agents are one line with an
  arrowhead at each end.
  Past 300 conversations the graph draws the 300 most recent and says so at the bottom; hover or
  select an agent to see all of its own. Past 200 agents only the cards and edges in view are drawn.
- **Shared memory.** Memory is one pill under the orchestrator, joined to it by a single trunk,
  however many entries were written. Hover or select the pill to see a line from every agent that
  read or wrote memory; hover or select an agent to see its own line, labelled with its counts
  ("25 written · 6 read"). **Memory flow** in the View menu hides the pill.
- **Subagents.** A worker's subagents sit in one container under it, with a count of how many
  are running or done. Click the header to collapse it to a row of avatars.
- **Focus.** Hover or select an agent to highlight its ancestors, descendants and merges and dim
  the rest.
- **View menu.** The toolbar keeps the backend and kind filters in view; layout, old attempts,
  dependencies, memory flow, animations and following new agents are in its **View** menu.
- **Layout.** The View menu switches between left to right and top down (remembered in the
  browser). The layout is layered so edges do not cross where it can avoid it, and each rank is
  aligned. Top down, more than six agents under the orchestrator wrap into balanced columns, each
  fed from a bus under the hub. The layout keeps the orchestrator in place as agents are added.
- **Camera.** A run, or a replay from the start, opens centred on the orchestrator with the goal
  and its first ring of agents, at a zoom where cards stay readable, however large the run. After
  that the camera stays where you leave it: new agents appear without moving it, live, in replay
  and while scrubbing. Switching direction centres on the orchestrator again, and leaving the graph
  for another view and coming back keeps your camera. The fit button shows the whole graph, the
  target button centres on the orchestrator, and selecting an off-screen agent elsewhere (the side
  panel, a list, "Show on graph") brings it into view. **Follow new agents** in the View menu (off by
  default) brings back a camera that frames new work as it appears: the whole graph while it stays
  readable, otherwise the orchestrator with the running (or selected) agents, their parents and two
  siblings either side; it pauses when you pan or zoom, until the fit button. Below 55% zoom cards
  show only their titles. A minimap appears on large runs while part of the graph is out of view.
- **Animations.** The Animations option turns all motion off; it is off by default when the
  system asks for reduced motion. Without motion, flows briefly highlight their edge instead.
- **Kinds.** Every agent sits in one tree at its depth. Workers and agents started with
  [`spawn`](coordination.md#managed-agents) are **managed**: they have their own process,
  worktree, gates and merge. Subagents are **in-process**: they run inside another agent's
  process. Each card has a small badge for its kind. The toolbar filter fades the other kind and
  counts both. The run header leads with tasks done, agents running now, cost and elapsed time;
  its **Details** shows tokens, the prompt cache, every agent started (managed, in-process and
  planners, retries included) and where the cost came from. While the run is running, the header
  also shows memory against the run's limit, in amber while new agents wait and red at the hard
  mark; hover it for processes, CPU, queued spawns and heavy commands
  ([machine resources](resources.md)).
- **Legend.** The Legend button explains the statuses and edge kinds.

![The legend over the agent graph, simulated demo](screenshots/legend.png)

*The legend (simulated demo).*

Replays keep every node in place while you play, scrub or change speed: steps fold only the new
events, nodes are never re-created, enter animations run only for nodes that are actually new,
and the view does not chase each step.

| | |
| --- | --- |
| ![Timeline of a real run](screenshots/real-timeline-light.png) | ![A run killed with kill -9 and resumed](screenshots/resume-timeline.png) |
| Timeline, real run (GHOSTLINE) | A real run killed with `kill -9` mid-task and resumed: the dashed line is the resume, the red bar the interrupted attempt |

## Needs you: answering from the UI

**Needs you** counts blocked tasks and decisions nobody has answered or defaulted yet. A decision
card shows the question, one button per option with the recommended one marked, an optional
free-text answer, the task that asked, and "Using recommended: A" once the planner has gone ahead.
Notes sit in a separate, collapsed list that you can dismiss. A blocked task's details open on its
blocker note with an answer box (Requeue, Cancel task, Just note), and answers appear on the
timeline as **You**.

| | |
| --- | --- |
| ![A decision card with options and the recommended one marked](screenshots/decision-card.png) | ![A blocked task's note and the answer box](screenshots/answer-panel.png) |
| A decision (synthetic run) | Answering a blocked task (synthetic run) |

Under full autonomy (`autonomy: "full"`) the section is called **Decisions**: it lists what the
planner decided in your place, each with its reason and the task that asked, plus the operator
items (human-only needs the run worked around). Nothing there waits for you.

Answers go through the same inbox as `octoswarm answer`, and the running orchestrator applies each
one exactly once. Answering works only from a live tracker on a loopback address: the server checks
that the request's Host and Origin are its own loopback address and that it carries a per-launch
token. Replays, simulated demos, finished runs and trackers started with `--read-only` are
read-only.

## Inbox: messages from agents

Any agent (planner, critic or worker) can post a message addressed to you with the
`message_human` [coordination tool](coordination.md#messages-to-the-human): a finding, a
direction worth taking, a handoff only a human can do, a question or an alert. Each has a title,
a short markdown body, an importance and links (repository paths, commits, URLs).

- **Inbox** in the sidebar lists them newest first, with a count of unread ones; filter by kind or
  show only unread ones. The run header shows the same count as a badge; click it to open the
  Inbox. Click the sender or task to open its details.
- **Updates replace earlier versions.** A message with the same kind and title as an earlier one
  (or that names it in `supersedes`) replaces it; the card says "updated (replaces h1)", and the
  replaced version leaves the list and the counts (it stays in the log).
- **Mark read** on a message, or **Mark all read**, records an ack exactly as
  `octoswarm inbox ack` does.
- **Desktop notifications.** On your first visit the page asks the browser for permission (or
  offers **Enable desktop notifications** in the Inbox when the browser waits for a click). While
  the page is open, each new unread message raises a notification; click it to open the Inbox.
  Messages already there when the page loads never notify, and replays and recorded runs never
  do. Browsers allow notifications on `http://localhost` and HTTPS pages only, so open a remote
  tracker through an SSH tunnel to a local port.
- Messages come with the first screen of a large run (the lite snapshot), so the badge and the
  Inbox show before the rest of the run has loaded.

From a terminal, `octoswarm inbox` lists the same messages (`--unread`, `--history`, `--json`, `--run <id>`)
and `octoswarm inbox ack <id...>` or `--all` marks them read. `octoswarm status` shows how many
are unread. To forward each message somewhere else (email, Slack, a phone), set
[`notify.human`](configuration.md#messages-to-the-human).

## Requests: resources agents need

Agents file a [resource request](coordination.md#resource-requests) when they need a credential,
dataset access, compute, budget, a tool, API quota or an action only you can provide.

- **Requests** in the sidebar shows the open ones first (blocking and high urgency at the top),
  with a count; the run header shows the same count as a badge. **All** adds settled ones with how
  they were settled (a check passed, you fulfilled or declined it, the agent withdrew it).
- Each card says what to provide, why, the drop path or the action, the workaround in use, the
  tasks it unblocks, the check that tells when it is met, and the exact command to fulfill it with
  a copy button (a remote form over ssh when `requests.ssh` is set).
- Secrets never go through the dashboard: install files with the command. For requests that ask
  for an action, **Mark done** records what you did (a note); **Decline** records why not, and the
  planner goes on with the workaround. Both work as `octoswarm request` does.
- A new request also lands in the Inbox as a `request` notice with a desktop notification;
  **Open in Requests** goes to it.

## Messaging a running agent

The details panel of a running worker, managed agent or subagent has a **Message** box. Use it to
tell an agent something mid-task ("use pnpm, not npm"). Tick **Interrupt** to stop its current
turn and hand it the message right away. The same works from a terminal:

```bash
octoswarm steer <agent-id> "Use pnpm, not npm" [--interrupt] [--run <id>]
```

Agent ids are in the details panel and in `octoswarm status`. Each message shows up in the
agent's activity and on the timeline as "You → agent", with its status:

- **Queued:** not delivered yet.
- **Delivered:** handed to the agent, with how.
- **Acknowledged:** the agent produced output after receiving it.
- **Not delivered:** the agent ended and nothing will continue its task, with the reason.

How a message reaches the agent depends on its backend:

| Backend | Delivery |
| --- | --- |
| Claude Code | A hook adds it after the agent's next tool call, or when it tries to stop. |
| Codex | A hook adds it after the agent's next tool call. |
| Cursor | Octoswarm stops the current turn and resumes the same session with the message. |
| Gemini CLI, OpenCode | Octoswarm can't resume these sessions, so the message waits until the turn ends. The agent then starts a new session with its brief and the message, in the same worktree. |

A message that arrives as a turn ends is delivered by resuming the session, or in a new session on
Gemini CLI and OpenCode. `--interrupt` always stops the turn. Set `backends.<name>.steering:
"interrupt"` to interrupt Claude Code or Codex agents instead of using their hooks.

A message for a subagent goes to the subagent itself on Claude Code, whose hooks report which
subagent they run in. Elsewhere it goes to the parent with a request to forward it. If the
subagent finishes before reading it, the parent gets it. A message that the agent's attempt ended
without reading goes into the brief of the task's next attempt, or is dropped once the task is
finished.

Messages go through the run's inbox like answers, so each one is recorded once (`user_steer`) and
delivered once (`steer_delivered`, with its method), even across a crash and resume. The Message
box has the same protections as answers: a live tracker on a loopback address, matching Host and
Origin, and the per-launch token. Agents treat a message as yours only when it carries their
brief's token, so text in tool output cannot pose as you.

## Feedback to the planner

To change the plan or several agents at once, tell the planner. Select the **Goal** node or a
planner node: its panel has a **Send feedback** box under "Feedback to the planner". The same
works from a terminal:

```bash
octoswarm feedback "Drop the CSV export; users want JSON" [--run <id>]
octoswarm steer planner "..."          # the same thing
```

The planner reads feedback in a short planning pass. The pass starts at once, or right after the
current one finishes. While it runs, ready tasks keep starting and finished attempts keep gating
and merging, unless the pass is reading your feedback or answers—in that case ready work waits for
the plan. In that pass the planner can:

- **forward** a tailored message to each running agent the feedback affects. The message is
  delivered like your own, and shows in that agent's activity as "Planner → agent" with your
  feedback quoted;
- **revise the plan**: add tasks, cancel ones that no longer fit, or `prioritize` what starts first;
- **record** lasting guidance as decisions, which every later brief gets from memory.

Each feedback item shows its status: "Waiting for the planner", then "Read in plan revision N,
forwarded to K agents", with each forward and its delivery under it. The Goal's plan history lists
what each pass did ("read 1 feedback message, 2 messages to running agents"). On the graph, a
forwarded message is a message edge from the planner to the agent, and on the timeline it is a
"Planner → agent" marker.

Feedback is marked read in the same `plan_revised` event that acts on it, so it is handled exactly
once, even if the orchestrator crashes mid-pass. Feedback sent while the run is stopped waits for
`octoswarm resume`. Solo runs have no planner, so the command refuses there.

## Projects dashboard

![Projects overview with synthetic projects](screenshots/projects-overview.png)

*The projects dashboard on synthetic demo projects (`tsx scripts/projects-demo.ts serve`). No
models were called.*

`octoswarm serve` is one tracker for every project on the machine. The landing page lists them
all; a sidebar tree (host, projects, runs, live agents, with status dots, CPU and memory) stays on
the left for quick switching. Opening a run shows its agent graph, with the other views as tabs.

```sh
octoswarm serve                          # registered projects, port 4318
octoswarm serve --root /srv/projects     # plus every project one level under /srv/projects
octoswarm serve ~/work/api ~/work/web    # plus these folders
octoswarm projects                       # list the registry (~/.octoswarm/projects.json)
octoswarm projects add [dir] [--name n]
octoswarm projects remove <dir|name>
```

`octoswarm run` registers its repository, so `serve` with no arguments finds every project you
ran. Folders that appear under a `--root` while it runs show up without a restart. `--name` sets
the host name in the tree; `--no-registry` serves only roots and listed folders.

- **Overview.** Status (running, needs you, blocked, done, failed, stopped), run age, wall time,
  tasks, agents per backend, merges, cost, last activity and the Needs you count. Running work
  comes first; filter by status and search. One server-sent event stream updates every project.
- **Split view.** Pin up to four runs or loop folders in the tree and press Split view to see them
  side by side, for example several attempts at the same goal with different models.
- **Live logs.** An agent's details panel has a Log tab: its output and its subagents', with
  timestamps and colors by line type. Filter, follow or pause.
- **Answers.** The answer box works per project, with the same checks as `ui`.

| | |
| --- | --- |
| ![Run graph in the projects shell](screenshots/projects-run.png) | ![Split view of two run graphs](screenshots/projects-split-graphs.png) |
| Run view with the projects tree (synthetic) | Split view (synthetic) |

**Loop folders.** With `serve --include-loops`, a folder with a `.loop/` directory is shown
read-only as a single-agent loop. Its status comes from `STOPPED` (`done: ...` means done;
`stuck`, `fail`, `error` or `broken` means failed), the last line of `driver.log` and how recently
anything was written. The page shows sessions from `progress.jsonl`, a test grid from its
`tests_<group>` fields, `git log` and a live tail of `driver.log` and the current transcript.
`.loop/loop.json` (`{"backend": "...", "model": "..."}`) sets the backend shown.

**Checks.** Any project can show a test grid by writing `.octoswarm/checks.json`:

```json
{ "updatedAt": "2026-10-18T10:00:00Z", "groups": { "unit": { "m1": { "pass": 6, "total": 6 }, "m2": { "pass": 3, "total": 7 } } } }
```

**In Docker.** The default image runs `serve` over mounted folders, read-only:

```sh
docker run -d -p 4317:4317 -v /srv/projects:/projects:ro ghcr.io/hileamlakb/octoswarm serve --root /projects
```

See [deployment](deployment.md#dashboard-in-docker) for the details. `serve` reads projects
through a small interface so other hosts can be added later.

## Starting and controlling runs

Starting a run spends money and runs code, so the dashboard does not start runs unless you turn
that on when you start it:

```sh
octoswarm serve --root ~/work --allow-launch          # or OCTOSWARM_ALLOW_LAUNCH=1
octoswarm serve --root ~/work --allow-launch --launch-root ~/scratch   # also allow repos under ~/scratch
```

On start, `serve` prints a one-time sign-in link and a token, and saves the token in
`~/.octoswarm/serve/<port>.token` (mode 0600; `OCTOSWARM_HOME` moves it). Open the link to sign
in that browser, or paste the token on the sign-in form. `--open` opens the link for you. Each
start makes a new token and signs out every browser. Scripts can send
`Authorization: Bearer <token>` instead.

Without `--allow-launch`, the dashboard is read-only for runs. Its pages show no **New run**,
**Add task**, **Stop** or **Resume**, and those endpoints answer 403. Answers and messages to
agents work as before. `--allow-launch` cannot be combined with `--read-only`.

### New run

**New run** sits at the top of the sidebar, on the projects page and on each project's page. The
form has:

- **Project**: a git repository under a `--root` or `--launch-root` folder, or one the dashboard
  already serves. "Another git repository…" takes an absolute path inside those folders.
- **Goal**: what the run should achieve. **Load from file…** fills it from a Markdown or text file
  in the repository, such as `GOAL.md`.
- **Title**, optional. Without one, the planner names the run.
- **Planner**: Automatic, or one model.
- **Worker models**, optional, each with a note on when to use it. Without a list, the planner
  picks per task from every model that works. This is the config's `workerPool`.
- **Merge gates** and **Completion gates**, filled from the project's config. Without one, they
  are filled from what `octoswarm init` would suggest (`package.json` scripts, Makefile, Cargo,
  Go).
- **Advanced**: JSON merged over the project's config for this run, such as
  `{ "concurrency": 4 }`.

No budget or cap is set unless you add one under Advanced. **Review** shows what will run.
**Start run** then opens the new run, which appears live in the sidebar.

The run starts exactly as `octoswarm run` does. The dashboard writes the merged config and the
goal to `.octoswarm/launches/<id>/` in the repository (excluded from git). It then starts
`octoswarm run --config … --goal-file …` as a detached process, with its output in `output.log`
next to them. The run does not depend on the dashboard: stopping or restarting `serve` leaves it
running, and `octoswarm resume` (or a supervisor that runs it) picks it up as usual. Resume uses
the same config file, recorded in the run's manifest.

![The New run form](screenshots/launch-new-run.png)

### Stop and Resume

A running run's header has **Stop**. **Stop after running agents finish** starts no new tasks and
ends the run once the running agents are done, as Ctrl-C does once. **Stop now** stops the running
agents too and checkpoints their uncommitted work, as a second Ctrl-C does. A stopped or
interrupted run has **Resume**, which starts `octoswarm resume <run>` detached. A completed run
has neither.

Stop requests go to the run as files in `.octoswarm/runs/<run>/control/`. An orchestrator from an
older version, which does not read them, gets SIGTERM instead.

### Add task

**Add task** in a run's header adds work to a running or stopped run. It takes a title, a
description, an optional model from the run's worker models, and "Start it before other waiting
tasks". Then pick how:

- **Send to the planner** (recommended). The request reaches the planner as feedback, in a pass
  that starts at once. The planner adds the task with dependencies and owned paths that fit the
  plan, uses the model you picked, and links the task to your request (the task's `request`
  field). For a stopped run, the request waits for Resume.
- **Run it as written, now** (running runs only). The task is created at once, with your
  description as its objective and no dependencies or owned paths, and starts when an agent slot
  is free. The planner then hears it was added and plans around it.

![Adding a task to a running run](screenshots/launch-add-task.png)

The request shows under the planner's feedback, with the task it became. On the graph, the
task's worker card has an **Added by you** tag. On the timeline, the You row has a diamond for
each request, filled once its task exists.

### What is recorded

Every start, resume and stop records who asked in the run's events: `run_started.launch`,
`run_resumed.launch` and `stop_requested.by`. Each holds `via` (`dashboard` or `cli`), the OS
user, the host, and for the dashboard the client address, the browser's user agent, the launch id
and the command. Task requests carry the same in `user_steer.by`. The timeline's You row shows
dashboard starts, resumes and stops, with the actor in the tooltip.

The dashboard never shows environment values or keys. The New run form lists models and whether
each backend is installed, nothing more. Error text from a failed start is shown with every
environment value whose name looks like a secret (KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL, AUTH),
and anything shaped like an API key, replaced by `[redacted]`. See
[security](security.md#starting-runs-from-the-dashboard).

## The simulated demo

`examples/demo` is a **simulated** run, generated by `scripts/make-demo.ts` (`pnpm
demo:generate`) to show a larger swarm: 22 agents building a Markdown static site generator, with
subagents, a blocker and a failed task. No models were called and no code was written. The
tracker labels it "Simulated demo".

```sh
octoswarm replay examples/demo
```

| | |
| --- | --- |
| ![Agent graph, simulated demo](screenshots/graph-light.png) | ![Agent details, simulated demo](screenshots/side-panel.png) |
| Agent graph (simulated) | Agent details (simulated) |

`pnpm screenshots [runDir] [outDir] [prefix]` and `tsx scripts/projects-demo.ts screenshots
[outDir]` regenerate these images. `tsx scripts/graph-shots.ts <runDir> <outDir>` captures the
graph in both directions and themes, and `tsx scripts/live-capture.ts <runDir> <outDir>` records
a run as if it were live (its events written to a fresh log on a compressed schedule) as webm, mp4
and gif. `tsx scripts/replay-flicker.ts [runDir]` plays, scrubs and changes speed on a replay and
counts re-created nodes, replayed enter animations and viewport jumps.

## OpenTelemetry export

Any run exports as OTLP/JSON traces, using the GenAI semantic conventions:

```sh
octoswarm export-otel .octoswarm/runs/<run-id> -o run.json
octoswarm export-otel .octoswarm/runs/<run-id> --endpoint http://otel-collector:4318   # POSTs to <endpoint>/v1/traces
```

The run is a root span; each agent is an `invoke_agent` span parented to its spawner, with model,
provider and token usage; each tool call is an `execute_tool` span. The mapping is in
[architecture](architecture.md#opentelemetry-mapping).
