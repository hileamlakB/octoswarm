# Merging and conflicts

How finished branches reach the integration branch depends on **`merge.mode`**. The default
**`mergeInQueue`** merges each accepted branch into an optimistic merge queue immediately; tests run
when promoting the queue head to your base branch. **`"gated"`** mode runs merge gates (and optional
batching) on each branch before merge, as before. See [Merge modes (mergeInQueue)](configuration.md#merge-modes-mergeinqueue).
When promotions stay red, failing tests are classified, get fix tasks, and merges of other work
wait for a green promotion: see [Red queue](configuration.md#red-queue).

When a task is ready to merge, Octoswarm merges its branch into the integration branch one task at
a time (`--no-ff`) in gated mode, or as soon as handoff checks pass in queue mode. If that merge
conflicts, the task's branch stays intact. What happens next depends on `merge.*` in the config (see
[configuration](configuration.md#merge-conflicts)).

## In-session conflict retries

By default (`merge.conflictRetries: 2`), a conflicting task does not fail immediately and the
planner is not asked to add a merge task yet. Instead the task goes back to **its own session and
worktree**, in the **same attempt** (session continuation when the backend supports it; the
handoff still stands). This is not a new attempt and does not consume `maxAttempts`.

The worker is told that its work passed its checks but merging into the integration branch
conflicted, and to:

1. `git rebase <integration branch>` (or `git merge <integration branch>` if the rebase gets tangled);
2. resolve every conflict keeping both sides' intent (the integration branch is other tasks' finished work);
3. rerun the task's checks, commit, and finish the turn as before.

The task then re-enters gating and merges again. Each round is logged as
`conflict_retry_started` (with `retry`, `max`, and `conflictFiles`) and closes with
`conflict_retry_result` (`outcome`: `merged`, `conflict`, `failed`, or `blocked`).

Set `merge.conflictRetries` to `0` to skip this path: the first conflict fails the task and the
planner is asked to add a merge task, as before.

After conflict retries are exhausted, behavior matches the old path: the task fails, the branch is
intact, and the planner trigger asks for a task that merges the branch and resolves the conflict.

## Generated files (`merge.derived`)

Some paths are outputs of a tool, not hand-edited source: engine import sidecars (`**/*.import`),
build manifests, audit reports, and the like. Listing them under `merge.derived` tells Octoswarm
to treat them as **generated**:

```json
{
  "merge": {
    "derived": [
      { "paths": ["**/*.import"], "regenerate": "godot --headless --import" },
      { "paths": ["docs/asset-audit.json", "docs/asset-audit.md"], "regenerate": "./scripts/regenerate-audit.sh" }
    ]
  }
}
```

Each entry has `paths` (repository-relative globs: `*`, `**`, and `?` only) and an optional
`regenerate` shell command.

On run start, Octoswarm writes matching globs to the shared `.git/info/attributes` (every
worktree sees them) and registers a custom merge driver `octoswarm-derived` in the repository's
local git config:

- On a **content conflict**, git tries a clean text merge; if that fails, the **integration
  branch's side** is kept (the checked-out side in a merge into integration, the upstream in a
  worker's own rebase).
- **Modify/delete** and similar conflicts during an orchestrator merge are settled the same way:
  the integration branch's version is checked out, or the path is removed if it exists only on
  the task branch.

The pre-handoff sync (`handoff.sync`) settles derived conflicts the same way, to the integration branch's side, before the worker is resumed for what remains. Workers rebasing in their worktrees use the same driver, so they should not hand-merge derived
paths; the brief says to regenerate after rebasing when `regenerate` is set.

After a merge **succeeds**, any derived file the merge settled or that **both sides changed**
since the merge base is rebuilt: each distinct `regenerate` command for the affected rules runs in
the integration worktree (it takes a **heavy-command slot** when the resource governor is on), and
any resulting changes are committed. A failing regenerate command **undoes the merge** and the
task gets a conflict retry on those files. Events: `derived_resolved` (`ok`, `commands`, optional
`sha`).

If derived files are settled but **source files still conflict**, the merge aborts as a normal
conflict; the worker's brief names the derived paths and regenerate commands anyway.

Projects should list every generated sidecar and manifest they rely on here, with a regenerate
command when the integration branch's copy is not enough on its own.

## Append-only lists (`merge.union`)

Paths in `merge.union` use git's built-in **union** merge driver: concurrent additions on both
sides keep **both lines** instead of raising a conflict. Typical uses are registries, shared
manifests, and changelogs that only grow.

Caveats:

- Git never reports a conflict for these files, so **removals and reorders** are not surfaced as
  merge conflicts; review or tests may need to catch bad edits.
- Line order from the two sides may **interleave** unpredictably.

Union rules are installed in the same managed block in `.git/info/attributes` as derived rules.

## Mixed conflicts

A single merge can touch both derived and ordinary files. Derived paths are settled (or left to
the driver during rebase); if anything else still conflicts, the merge fails and the task follows
the conflict-retry or planner path on the **remaining** paths only.

## Conflict loops (`merge.loopAfter`)

Two unfinished tasks that keep conflicting on the **same files** can waste retries racing each
other. When together they have conflicted at least `merge.loopAfter` times (default `2`) on files
both touched, the task that just conflicted **waits**: it stays queued until the other task lands,
then rebases once. The planner is told which files overlap and not to schedule more concurrent
work on them. Event: `conflict_loop` (`taskId`, `waitsFor`, `files`, `conflicts`).

## Merge tasks and attention (`merge.maxMergeTasks`)

When conflict retries are exhausted, the planner usually adds a small **merge task** whose brief
names the original task's branch. Octoswarm recognizes that chain by following branch names in
task specs (`mergeOrigin`).

After `merge.maxMergeTasks` (default `2`) such tasks exist for one **original** task's conflict
chain, the next conflict in that chain is **not** sent back as "add another merge task". Instead:

- the task fails with a note that it needs attention;
- `merge_needs_attention` is logged with conflict history;
- an operator note is appended to memory;
- the planner is told **not** to add another merge task for that origin.

## Hot files in planning

Every planning pass, once the run has seen any merge conflicts, includes the **most-conflicted
files** with counts and a short rule: do not schedule concurrent tasks that edit the same hot
file; give each hot file one owner task or shard it; workers should `claim` a hot file before
editing it. Generated paths belong in `merge.derived`; append-only lists in `merge.union`.

## Example config (Godot-style)

Globs use `*`, `**`, and `?` only (no `{json,md}` brace expansion):

```json
{
  "merge": {
    "conflictRetries": 2,
    "loopAfter": 2,
    "maxMergeTasks": 2,
    "derived": [
      { "paths": ["**/*.import"], "regenerate": "godot --headless --import" },
      { "paths": ["docs/asset-audit.json", "docs/asset-audit.md"], "regenerate": "./scripts/regenerate-audit.sh" }
    ],
    "union": ["CHANGELOG.md", "registry/*.txt"]
  }
}
```
