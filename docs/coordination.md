# Coordination: message box and leases

Each run hosts one coordination server (`octoswarm-coordination`) on loopback, exposed to agents as
MCP tools. Agents may use it; nothing in Octoswarm requires them to. Each agent decides for itself
whether to message others, claim work or spawn subagents. The default worker prompt describes the
tools in a few neutral lines, and you can rewrite or remove that text with
`octoswarm prompts --init` and `.octoswarm/prompts/worker.md`.

| Tool | Purpose |
| --- | --- |
| `send(to, subject, body)` | Message a task, an agent, `orchestrator`, `parent` or `all` ([addressing](#addressing)) |
| `inbox()` | Return your unread messages and mark them read |
| `claim(target, ttlSeconds, exclusive)` | Lease a task id or a path glob |
| `renew(claimId)` | Extend a lease by its original TTL |
| `release(claimId)` | Give a lease back |
| `who_has(pathOrTask)` | List the leases that cover a path or task |
| `roster(query?, includeRecent?, limit?)` | Who is running now, to find the right agent before sending ([roster](#roster)) |
| `spawn(title, objective, ...)` | Start a managed agent (see below) |
| `wait(ids?, timeoutSeconds?)` | Block until managed agents you spawned settle |
| `status(ids?)` | Report on managed agents you spawned without waiting |
| `headroom()` | The machine's memory, processes and CPU, queued spawns and whether new agents wait ([machine resources](resources.md)) |
| `message_human(kind, title, body, importance?, links?, supersedes?)` | Post to the human operator's inbox ([below](#messages-to-the-human)) |
| `request_resource(type, title, why, provide, workaround, triedAlready, dropPath?, action?, urgency?, unblocks?, satisfiedWhen?, key?)` | Ask the human for something the run cannot obtain itself ([below](#resource-requests)) |
| `withdraw_request(id, reason)` | Withdraw an open request you filed (the planner may withdraw any) |

## Messages to the human

`message_human` posts a message addressed to the person running the run, not to another agent.
Every agent can call it, including the planner and the plan critic.

| Field | |
| --- | --- |
| `kind` | `finding` (a result with real evidence), `direction` (a promising direction), `handoff` (work only a human can do), `question` (only a human can answer it) or `alert` (something going wrong) |
| `title` | The point in one line, up to 200 characters |
| `body` | Short markdown, up to 4,000 characters: why it matters, how strong the evidence is, what to do |
| `importance` | `low`, `normal` (default), `high` or `urgent` |
| `links` | Up to 20 repository paths, commits or URLs |
| `supersedes` | The id of an earlier message (`h3`) this one updates |

The orchestrator records each message as a `human_message_posted` event (ids `h1`, `h2`, ...), so
it survives restarts and replays, and returns its id. Nothing waits for an answer; a question that
blocks a task still goes to `orchestrator` or into the task's blocker. A repeat of the same title
and body from the same agent returns the earlier id without recording it again, and
[`notify.human.maxPerHour`](configuration.md#messages-to-the-human) caps the run's messages per
hour (30 by default, `0` for no cap); a post over the cap fails with a message saying so. The
default worker and planner prompts describe the tool and ask for genuinely notable things only,
as often as the goal asks; plans, status and progress summaries stay on the dashboard.

A message replaces an earlier one of the same kind and title in the same run (titles compare
without case, punctuation or spacing), whoever posted it, or the one it names in `supersedes`. The
inbox, its unread count and `octoswarm inbox` show only the latest version, marked "replaces h1";
the replaced ones stay in the event log, and `octoswarm inbox --history` lists them.

You read them in the dashboard's [Inbox](dashboard.md#inbox-messages-from-agents) or with
`octoswarm inbox`. Marking one read drops an ack in the run's inbox, which the orchestrator records
once as `human_message_acked`; until it does (or while the run is stopped), readers count the ack
as read already.

## Resource requests

When an agent needs something the run cannot obtain itself (a credential that must be issued in
the human's name, money or budget, a signed agreement or application, a physical-world action), it
files a request with `request_resource` instead of describing the blocker in prose (a handoff, a
note, a message). Before filing, agents are told to try the open routes (public mirrors,
open-access copies, alternative datasets, building the tool) and to say what they tried in
`triedAlready`, which is required.

| Field | |
| --- | --- |
| `type` | `credential`, `dataset_access`, `compute`, `budget`, `tool_install`, `api_quota`, `human_action` or `other` |
| `title` | What is needed, in one line |
| `why` | Markdown: why it is needed and what it unblocks |
| `provide` | Exactly what to provide, with the steps to get it and the file format |
| `dropPath` | Where a file or secret goes, inside [`requests.secretsDir`](configuration.md#resource-requests): absolute, relative to it, or with `$VARS` from the run's environment. Refused outside it |
| `action` | What the human should do when it is not a file (one of `dropPath` or `action` is required) |
| `workaround` | What the run does meanwhile |
| `triedAlready` | The open routes tried first and why each falls short (required) |
| `urgency` | `low`, `normal` (default), `high` or `blocking` (work cannot go on even with the workaround) |
| `unblocks` | Task ids it unblocks; default the caller's task |
| `satisfiedWhen` | Up to 5 checks, any of which means it is met: `{ "fileExists": "/abs/path" }` (the last part may hold `*`; a non-empty file or a directory), `{ "envVar": "NAME" }` (set in the run's environment), `{ "command": "..." }` (exits 0). Default: the drop path exists |
| `key` | A stable id, so refilings match |

The orchestrator records `resource_request_filed` (ids `r1`, `r2`, ...) and posts a `request`
notice to the [Inbox](#messages-to-the-human), so you get the desktop notification. Filing the same
request again (same key, same drop path, or same type and title) while it is open updates it
(`refiled`) instead of adding another; filing one you declined returns the decline; filing one a
check already meets says so. Text that looks like a secret value (cloud access keys, private keys,
provider tokens, `NAME_SECRET=value`) is refused in every field. Requests carry where a secret
goes, never the secret.

A request is settled once, as `resource_request_resolved`:

- **satisfied**: a `satisfiedWhen` check passed (checked every `requests.checkMinutes`);
- **fulfilled**: you ran `octoswarm request fulfill <id>`, which with `--from-file <path>` or
  `--stdin` installs the file at the drop path (mode 600, owned by the run's user, written to a
  temporary file and renamed, refused outside the secrets directory or through a symlink, never
  printed or logged), or with `--note` records what you did;
- **declined**: `octoswarm request decline <id> --note "<why>"`;
- **withdrawn**: the agent (or the planner) withdrew it with `withdraw_request`.

Satisfied or fulfilled, the blocked tasks it unblocks are requeued with fresh attempts and the
planner is told, so it can plan the work that uses the resource. Declined, the planner is told to
go on with the workaround and not to file it again. Every planning pass lists open, declined and
met requests. A `blocking` request open longer than
[`health.requestOpenHours`](configuration.md#run-health) (24) is a `request_open` health warning.

Like acks, your fulfils and declines go through the run's inbox: the CLI and the dashboard drop
`request-action-<id>.json` files that the orchestrator records within a minute, or at the next
resume. `octoswarm requests [--open] [--json]` lists requests (pending actions show as such), and
`octoswarm status --json` includes them under `requests`. The dashboard's
[Requests view](dashboard.md#requests-resources-agents-need) shows the same.

The commands each request shows come from [`requests.cli` and
`requests.ssh`](configuration.md#resource-requests). With `ssh` set, the remote form pipes a file
from your own machine without it ever being an argument or appearing on screen:

```sh
ssh me@host 'sudo -n -u octo octoswarm request fulfill r1 --stdin --repo /srv/project' < ~/Downloads/keys.env
```

## Identity

Each top-level agent launch gets its own credential, which fixes who is calling, so tools take no
identity argument. Subagents run inside their parent's process and act under the parent's
identity: their messages and claims are the parent's.

## Mailbox

Delivery is pull-based. Messages stay out of an agent's context until it calls `inbox()`, which
returns unread messages and records each one as read.

- `all` delivers to the agents registered at send time plus the orchestrator, excluding the
  sender.
- Unread mail survives a resumed run, and a task's next attempt also receives mail sent to its
  earlier attempts.
- Mail to `orchestrator` is added to the planner's next pass and then marked read.

### Addressing

`to` is resolved before delivery, in this order:

1. An alias: `orchestrator`, `planner`, `lead` or `coordinator` reach the planner; `all`,
   `everyone`, `everybody` or `*` broadcast.
2. An exact agent id (`acceptance-engine-a2`).
3. `parent` (or `spawner`): the agent that spawned you with `spawn`. A worker the planner started
   has no parent agent and is told to use `orchestrator`.
4. A task id, or `task:<id>`: the task's live agent, or its latest attempt when none is running.
   Mail to a task therefore reaches whichever attempt is working on it.
5. A loose match, ignoring case and punctuation, on an agent id, then a task id, then a task
   title, when exactly one agent matches (`Acceptance Engine` finds `acceptance-engine`).

A name that matches several agents, or none, is refused and nothing is sent. The error suggests
up to five close names, by edit distance and by shared words, where a word cut short or misspelt
near its end still counts (`accept-engin` suggests `acceptance-engine`). It then lists up to 12
running agents, the closest to the name first and then the newest, so the sender can retry with
one of them rather than broadcast. The refusal is recorded as `message_rejected` with those candidates. When a name was
resolved, `message_sent` records what the sender wrote (`addressedAs`) and how it was resolved
(`resolvedVia`). The Messages view then shows "To “acceptance-engine” (agent acceptance-engine-a2,
the agent on that task)". Agent ids and `orchestrator` behave as before.

### Roster

`roster()` lists who is active in the run, one line per task, so an agent can find the right
recipient and then send to its task id. Each line gives the task id and title, the agent id of its
latest attempt, `worker` or `managed`, `backend:model`, the status (`running`, `waiting on
children`, `starting`, `gating`, `merging` or `queued`), the agent that spawned it, owned and
claimed paths, how long it has run, and its live progress (thinking, writing a tool's input) or
latest tool call. The caller's own task, its parent and its children are marked and listed first,
and a header says whether the planner is planning.

```
Roster: 1 running, 1 waiting on children, 1 queued. Planner: idle, reached as "orchestrator".
Send by task id (the first field); it reaches whoever works on that task now.
- [you] api "Build the REST API" | agent api-a2 | worker claude-code:claude-sonnet-4-5 | waiting on children 25m, 1 open child | owns src/api/**
- [child] api--auth-tests "Auth tests" | no agent yet | managed claude-code:claude-haiku-4-5 | queued | parent api-a2 | owns tests/auth/**
- ui "Build the dashboard" | agent ui-a1 | worker codex:gpt-5.5 | running 12m | owns ui/** | claims src/shared/types.ts | last: writing Edit input for 20s
```

- `query` keeps lines whose task id, title, agent id, role, `backend:model` or status contain every
  word, or whose owned or claimed paths overlap a path word (`src/api/routes.ts` finds the owner of
  `src/api/**`).
- `includeRecent: N` adds tasks whose latest attempt finished in the last N minutes, with how they
  ended and the first line of their summary. Off by default.
- At most 20 lines by default (`limit`, up to 100); the rest are counted, so the result stays
  cheap.

The roster is built from the run's folded event log, the same state mail addressing reads, so it
is the same after a resume or a replay: agents a stop interrupted are not listed as running, and
a task they leave queued shows as `queued` until its next attempt starts.

## Leases

- **Lifetime.** A lease has a TTL of 1 to 3600 seconds. While the owning agent process is alive,
  the harness renews its leases automatically. When the process exits or dies, its leases are
  released, and a lease that is not renewed expires.
- **Across a stop or crash.** When the run stops or crashes, leases are parked instead: they keep
  their expiry and still block others, and the next attempt of the same task takes them over with
  a fresh TTL (`handed_over`) and is told the new claim ids by message. Resume releases parked
  leases whose task will not run again, and a completed run releases everything.
- **Task versus path claims.** A known task id (or `task:<id>`) is a task claim: it reserves the
  task's identity and never conflicts with path claims. Anything else is a repository-relative
  path glob (`*`, `?`, and `**` as a whole segment); a pattern also covers everything below it,
  including files that do not exist yet.
- **Exclusive versus shared.** Exclusive claims conflict with any overlapping claim held by another
  agent; shared claims coexist. Claims are atomic, so two agents never hold overlapping exclusive
  claims. Declared task owned paths do not create leases.

## Managed agents

A worker can start another worker with `spawn`. The new agent is a managed agent: Octoswarm runs
it like a planned task, in its own process and worktree, with a full brief, gates, retries and
crash recovery. A native subagent, by contrast, runs inside its parent's process and shares its
worktree.

- **Branches.** The child's branch starts from the caller's branch. When the child finishes and its
  gates pass, it merges into the caller's branch, not the integration branch. If that merge
  conflicts (the caller kept editing the same files), the child still counts as done and the
  caller is told to run `git merge <branch>` itself.
- **Results.** The child's status, merge and HANDOFF.md summary come to the caller's inbox, and
  `wait` and `status` return the same.
- **Arguments.** `spawn` takes `title` and `objective`, plus optional `definitionOfDone`,
  `ownedPaths`, `notes`, `backendModel` (`backend:model`, default the caller's) and `wait`
  (block until it settles).
- **Waiting.** `wait` returns after at most 240 seconds on Claude Code, Codex and Gemini CLI, and
  50 seconds on other harnesses, which close MCP calls sooner. `"settled": false` means call it
  again.
- **Open children.** A caller cannot finish while a child it spawned is open. If it ends its turn
  early, Octoswarm waits for the children, then resumes the caller's session with how each one
  ended. This uses the same continuation flow as subagents that were cut off.
- **Retries and failure.** A caller's retry reuses its branch, so children keep merging into it,
  and the new attempt's brief lists them. If the caller's task fails for good or is cancelled,
  its open children are cancelled.
- **Limits.** Children start right away and do not count against `concurrency`. Nesting has no
  default limit: a child can spawn its own children. `limits.maxDepth` caps the depth and
  `limits.maxAgents` the total.
- **Models.** `backendModel` must be one of the run's worker models (the pool, the models the
  goal lists, or what is available). The worker brief lists the pool when it has several models
  and asks workers to give small pieces the faster or cheaper ones.
- **Fan-out.** The default worker brief asks workers to spawn one managed agent per independent
  piece at once and wait for them together, and children to do the same with their own pieces.

In the event log a managed agent's `agent_spawned` has `managed: true` and the caller as
`parentId`. Its task spec has `parent: { taskId, agentId }`, and its merge events have `into`.

## Commit enforcement

Each agent worktree gets a git pre-commit hook. A commit that stages a path covered by another
live agent's exclusive path claim is rejected with a message naming the holder and the claim.
Shared claims and task claims never block commits.

## Backends

The server is passed to agent launches through per-run MCP configuration files for each backend
whose CLI supports MCP servers (a stdio bridge forwards to it for CLIs that only launch stdio
servers). Your global CLI configuration is not modified. Backends without that support run without
the tools, and coordination stays optional either way.

## In the tracker

Every message and lease change is a run event (`message_sent`, `message_read`,
`message_rejected`, `lease_claimed`, `lease_renewed`, `lease_released`, `lease_expired`,
`lease_denied`, `commit_rejected`). A refused send (an unknown recipient, or yourself) is recorded
as `message_rejected` with the error the sender got. `message_read` names the `reader` when a later
attempt read an earlier attempt's mail, and `plan_revised` lists the orchestrator mail that pass
read (`mail`). The agent graph draws messages as directed arrows; the Messages view lists them
with per-recipient read state and what came of them, and the Locks view shows holders, targets,
mode, TTL remaining, and released, expired and denied claims. Viewing never marks messages read,
and replay uses the event clock.

## Why it is optional

Published experience with agent swarms is mixed on peer messaging and agent-managed locks: flat
swarms sharing locks tend to slow down, and most working setups route knowledge upward through
handoffs. Octoswarm's default flow (planner, isolated worktrees, handoffs, serial merges) works
without any coordination calls. The toolkit is there for goals where agents genuinely need to
talk or reserve paths, and every use of it is visible in the tracker.
