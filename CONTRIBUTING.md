# Contributing to Octoswarm

Thanks for helping. Bug reports, fixes, new backends and documentation are all welcome.

## Development setup

You need Node.js 22 or newer, pnpm (the version in `package.json` `packageManager`; `corepack enable`
picks it up) and git.

```sh
git clone https://github.com/hileamlakB/octoswarm.git
cd octoswarm
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --help        # or: pnpm octoswarm --help
```

`pnpm dev:ui` runs the tracker UI with hot reload against a tracker on port 4317 (start one with
`pnpm octoswarm replay examples/demo` or `pnpm octoswarm ui`).

You do not need any agent CLI, API key or network access to build Octoswarm or run its tests.

## Tests

```sh
pnpm typecheck   # core, scripts, tests and the UI
pnpm test        # vitest: unit, parser fixtures, fake-backend runs, the chaos test
pnpm build       # CLI and UI bundle
```

- Backends are tested against recorded JSONL streams in `tests/fixtures/` and a fake adapter
  (`tests/fake-adapter.ts`). Fixture provenance is pinned in each backend's `README.md` there;
  label synthetic edge cases as synthetic.
- **The chaos test** (`tests/chaos.test.ts`) runs a fake five-task run and `kill -9`s the
  orchestrator at random points 15 times, then checks the run still completes with a contiguous
  log, every task done once, at most one merge per task and every task's files landed. The kill
  schedule is seeded (default 7); try others with `CHAOS_SEED=<n> pnpm test tests/chaos.test.ts`.
  Any change to the event log, recovery, merging or the orchestrator loop should stay green across
  a few seeds.
- `tests/smoke/stub-claude.mjs` is a stand-in Claude Code CLI for smoke-testing an installed build
  (npm tarball or Docker image) without a model. CI uses it.

## Docker

```sh
docker build -t octoswarm .                     # dashboard image
docker build --target full -t octoswarm:full .  # with git and the agent CLIs
```

## Pull requests

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Branch from `main`. Keep a pull request to one change; split refactors from behavior changes.
3. Add or update tests. New behavior needs a test; a bug fix needs a test that fails without it.
4. Update the docs in `docs/` and the README when behavior, flags or defaults change, and add a line
   under "Unreleased" in `CHANGELOG.md`.
5. Run `pnpm typecheck && pnpm test && pnpm build` before pushing. CI runs the same checks plus the
   Docker builds.
6. Write commit messages and the PR description in plain language: what changed and why.

### Design rules

- **No dictated team shape or model.** Models, worker counts, subagents and limits come from the
  user (goal, flags, config). Do not add default caps, budgets or timeouts.
- **The event log is the source of truth.** State must be derivable by folding `events.jsonl`;
  anything the orchestrator acts on is logged (and fsync'd) first.
- **Backend policy stays in its adapter.** To add a backend, implement a stream parser and a
  command builder, register it in `src/agents/registry.ts` and add offline fixture tests (see
  [docs/architecture.md](docs/architecture.md#adapters)).
- **Never log or display key values.** Key names only.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Report security issues
privately as described in [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the Apache License 2.0.
