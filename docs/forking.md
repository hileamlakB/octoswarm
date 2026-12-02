# Forked starts

A fresh agent starts with an empty conversation. It has no cache, so its first requests pay
cache-write prices for its CLI's system prompt, tool list, the repository's instruction files and
its brief, and then for everything it reads to orient itself. Octoswarm can start an agent from a
copy of an existing session instead, so that its first request reads that prefix from the
provider's cache. This page covers what that is worth, what each CLI supports, and what Octoswarm
does.

## What cold starts cost

These figures come from the GHOSTLINE run (`ui-hud-menus-briefing-sc`, 230 agent sessions, $504.92
at list prices). Claude Code reports usage per request, and Codex reports it per turn.

| | Share of cost |
| --- | --- |
| Cache writes, all requests | 38.3% |
| Each session's first request | 8.3% ($41.36, of which $39.34 is cache writes) |
| First 10 requests of each session | 25.0% |
| Requests before a worker's first edit (orientation; median 14 requests) | 27.3% ($136.71) |

A fresh Claude Code session's first request had a median of 34,596 tokens: 22% was read from
cache (the system prompt and tools, which are shared across directories) and 78% was written.
A fresh Codex session read nothing from cache on its first turn. Over whole sessions, cache hit
rates are already high (Claude Code 91.2%, Codex 97.0%, Cursor 94.0%), so the waste is
concentrated at the start of each session.

The files agents read while orienting overlap less than expected. Files read by at least 10% of
agents made up only 10.5% of the early read volume. A shared "read the repo" base would therefore
save little, which is why Octoswarm does not pre-read files into bases.

## What each CLI supports

| CLI | Fork a session | Does the fork read the parent's cache? | Resume |
| --- | --- | --- | --- |
| Claude Code | `--resume <id> --fork-session` | Yes, including from another directory: a fork's first request read 75,939 of 76,260 tokens. | `--resume <id>` |
| Codex | `codex exec fork <id>` | No. The cache key is the session id, so a persisted fork read 0 cached tokens. `--ephemeral` forks keep the parent's key and hit (15,054 of 15,279 tokens), but cannot be resumed, so Octoswarm does not use them. | `codex exec resume <id>` (hits) |
| Cursor CLI | No | | `agent --resume <id>`, only from the same directory |
| OpenCode | `opencode run --session <id> --fork` | Not measured; Octoswarm does not fork OpenCode sessions yet | `--session <id>` |
| Gemini CLI | No | | `--resume <id>`, per project |

The prompt cache is per prefix: tools, then system prompt, then messages. A Claude Code session
opens with its working directory and git status, so two fresh workers in different worktrees share
only the system prompt and tools. A fork, by contrast, inherits the parent's whole prefix and is
told about its new directory in a later message.

## What Octoswarm does

A worker's first attempt starts in one of four ways, checked in this order:

1. **Retry fork.** If the task's previous attempt failed (or finished and was retried) on the same
   backend and model, its session was not hung, OOM-killed or broken, its context is below 120k
   tokens and no other attempt has continued it, the new attempt continues it. Claude Code forks
   it; other backends resume it (Cursor only when the worktree is the same). The prompt is a short
   retry brief: why it is retried, where it stopped, new answers and messages.
2. **Parent fork.** A managed agent spawned with `fork: true` starts from a copy of its caller's
   session when both run on the same backend and model. Use this while the caller's context is
   small and relevant to the child's piece. `spawn` reports whether the child forked, or why it
   starts fresh.
3. **Base fork.** Workers fork a warm base session for their backend and model. A base is a
   session primed with the shared part of the worker brief in a directory holding the repository's
   instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude`, `.mcp.json`) at the integration branch.
   It has the same tools and coordination server as a worker. One base is primed per
   backend, model, effort, extra arguments and subagent policy. It is re-primed when the shared
   brief changes or after `fork.baseMaxAgeMinutes`. Workers wait for a base being primed for up to
   45 seconds, then start fresh.
4. **Fresh.** The full brief, as before.

Escalation to another backend or model never forks; the new attempt gets the previous attempt's
handoff and work so far in its brief, as before.

A forked worker's first message names its kind of start, its new working directory and branch,
and says it must not continue the parent's task. A forked worker gets a new coordination token,
and its prompt says any earlier token in the conversation is no longer valid.

### Cache-friendly briefs

The worker brief (`prompts/worker.md`) is split at `<!-- octoswarm:task -->`. Everything above the
marker is the same for every worker in a run: how to get work merged, boundaries, tests,
coordination tools and the run's integration branch. Everything below it is the task: its id,
objective, branch, owned paths, effort, messages and answers. Fresh workers send the brief in this
order too, so the shared part comes first. A base holds only the shared part, so it carries no
task's private messages.

### The base's no-op command

The base runs `true` once before it answers `READY`. Claude Code's first request ends with an
environment message, and a fork does not reuse the cache entry written at it. With a one-request
base, each fork re-wrote 3,702 tokens. With one tool call, which adds a second request, each fork
re-wrote 523 and read 31,350 (98.4%). The extra request costs about $0.004 on Sonnet.

### Accounting

A fork of a finished session (a base, or a failed attempt) reports totals that include its
source's, as the source last reported them. Octoswarm seeds such a fork's counted totals with
those (`usage.settled` marks the reports), so only the fork's own usage is counted. A fork of a
parent still mid-turn (`spawn` with `fork: true`) reports only its own usage, so it starts from
zero. In the last live run below, every agent's logged cost matched what Claude Code reported for
it. A base's cost is logged once, in a `fork_base_ready` (or `fork_base_failed`) event, and
counted in the run total. New event fields: `agent_session.forkedFrom`, `fork` (`base`, `retry`
or `parent`) and `forkedFromAgent`.

Session files must be readable by the forking process. Claude Code keeps them under
`$HOME/.claude/projects/`, so bases and workers run as the same user with the same `HOME`, which
is how Octoswarm launches every agent.

## Dashboard

- **Agent cards:** a ⑂ on the context chip marks a forked start. The cost chip's tooltip shows the
  agent's cache hit rate and what its first request cost.
- **Agent panel:** a "from cache" stat, the session it forked from and how (with a link to the
  parent agent), and the first request's cost and cache share.
- **Page header:** the run's "from cache" share. Its tooltip shows what first requests cost and
  their share of the run, how many agents forked, and how many warm bases were primed and their
  cost.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `fork.enabled` | `true` | Master switch for every kind of fork. |
| `fork.base` | `{ "claude-code": true }` | Backends whose workers fork a warm base. `true` or `false` sets every backend listed. Only backends whose forks read the parent's cache are used, so Codex is skipped even if listed. |
| `fork.retries` | `true` | Continue a failed attempt's session on retry. |
| `fork.baseMaxAgeMinutes` | `60` | Re-prime a base this old. At least `1`. |
| `spawn.forkDefault` | `false` | Fork managed agents when `spawn` does not say. |

There are no caps. Forking applies only where it reads cached tokens.

## Benchmarks

### Synthetic

`OCTOSWARM_LOG_LEVEL=error pnpm bench:fork [model]` runs the real orchestrator against a simulated
Claude Code that models the prompt cache. Its sizes match the measurements above: the real
rendered brief, a 12,883-token system prompt and tool list shared across directories, a
per-directory environment block and 14 orientation requests of 1,500 tokens each. Results at
Sonnet 5.5 list prices (Opus scales by 2x):

| Workers | First requests, cold → forked (incl. base) | First-request cache hits | All worker requests, cold → forked |
| --- | --- | --- | --- |
| 2 | $0.039 → $0.031 (−20%) | 68% → 97% | $0.335 → $0.327 (−2.2%) |
| 4 | $0.078 → $0.044 (−43%) | 68% → 97% | $0.670 → $0.637 (−4.9%) |
| 8 | $0.156 → $0.071 (−55%) | 68% → 97% | $1.340 → $1.256 (−6.3%) |
| 16 | $0.316 → $0.126 (−60%) | 68% → 96% | $2.685 → $2.499 (−6.9%) |

The base costs $0.018 once. Base forks save on each worker's first request, which grows with the
shared brief and instruction files. They do not cover orientation, which differs per task.

### Live

Four small runs on the GHOSTLINE server, using Claude Code with Sonnet 5.5 at low effort for the
planner and workers ($1.00 in total). The goal was three small Python modules with tests, and the
worker for one module was told to hand half of it to a managed agent spawned with `fork: true`.
First requests in the last run:

| Agent | Start | First request | Read from cache | Written | First-request cost | Session cache hits |
| --- | --- | --- | --- | --- | --- | --- |
| `slug-a1` | base fork | 20,198 | 18,176 (90.0%) | 2,020 | $0.0070 | 92.8% |
| `wordcount-a1` | base fork | 20,220 | 18,176 (89.9%) | 2,042 | $0.0071 | 93.0% |
| `roman-a1` | base fork | 20,372 | 18,176 (89.2%) | 2,194 | $0.0076 | 94.9% |
| `roman--from-roman…-a1` | fork of `roman-a1` | 24,249 | 22,186 (91.5%) | 2,061 | $0.0074 | 96.3% |
| `roman--from-roman…-a2` | retry fork of `-a1` (its gate failed) | 27,284 | 25,923 (95.0%) | 1,359 | $0.0060 | 97.8% |
| `planner-1` | fresh | 20,785 | 10,358 (49.8%) | 10,425 | $0.0272 | 49.8% |

The base cost $0.0215 to prime. Each base fork read all of it (18,176 tokens) and wrote only its
own task. In the first run, which used a base without the no-op command, forks read 15,042 tokens
and wrote about 4,800 ($0.0138). Every forked agent committed only in its own worktree, and its
branch merged. Each agent's logged cost matched Claude Code's own report for it, net of what its
source had reported (for example, `roman-a1`: $0.0650 reported, minus the $0.0215 base, gives
the $0.0435 logged).

This repository is tiny, so the shared prefix is small and so is the saving per worker: about
$0.007 per base fork, against a base that cost $0.0215. The saving grows with the shared brief,
instruction files and project MCP tools, and with the number of workers forking one base.

### Expected effect on a run like GHOSTLINE

Each forked Claude worker avoids writing roughly 25k tokens of its first request. At Opus prices
that is about $0.12 per worker, or $8–16 over that run's Claude workers. Spawn forks target the
orientation phase of children, whose parents have already read the relevant files: up to about
$64 there, depending on how often planners and workers spawn with `fork: true`. Retries add less,
because interrupted attempts were already resumed (27 of 32 same-model retries).
