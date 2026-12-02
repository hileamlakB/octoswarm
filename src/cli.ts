#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { describeBackendFailure } from "./agents/failure.js";
import { RUNAWAYS_SHOWN, runawayLines } from "./projects/log-lines.js";
import { requiredVersion, resolveCommand } from "./agents/binaries.js";
import { describeMcp, formatMcpView, type McpBackend } from "./agents/mcp-isolation.js";
import { commandVersion } from "./agents/process.js";
import { AdapterRegistry } from "./agents/registry.js";
import { COORDINATION_SERVER_NAME } from "./coordination/index.js";
import { PLANNER_PREFERENCE, availableRunners, buildCatalog, choosePlanner } from "./catalog/catalog.js";
import { priceUsage } from "./config/pricing.js";
import { adapterPricing } from "./agents/adapter.js";
import { TEMPLATE_NAMES, loadTemplate, repoTemplatePath, shippedTemplatePath } from "./prompts/templates.js";
import { BINARY_ENV_VARS, CONFIG_FILENAMES, ConfigError, DEFAULT_COMMANDS, applyBinaryOverrides, applyEscalation, applySandboxOverride, applyWorkerPool, checkAutonomy, describeGates, describePromotion, finalGates, gateWarnings, loadConfig, markExplicit, mergeGates, mergeInQueue, octoswarmToolsDir, parseRoleFlag, parseSubagentPolicy, type BackendSettings, type Config } from "./config/config.js";
import { loadDotenv, missingReferences, presentKeys, resolveEnv, scopedEnv, type EnvMap, type ResolvedEnv } from "./config/env.js";
import { EventLog, EventLogUnreadableError, readEvents } from "./events/log.js";
import { toOtlp } from "./events/otel.js";
import { PLANNER_TARGET, type LaunchActor, type RunEventInput } from "./events/types.js";
import { OCTOSWARM_IDENTITY, gitIdentity, repoRoot } from "./git/git.js";
import { deleteRunBranches, removeRunWorktrees } from "./git/cleanup.js";
import { diskUsage, prunePass, type PruneReport } from "./git/prune.js";
import { formatSize } from "./state/abandoned.js";
import { gb } from "./resources/governor.js";
import { submitPrune, waitForPruneResult } from "./steering/control.js";
import { logger } from "./log.js";
import { PRODUCT_NAME, PRODUCT_VERSION, STATE_DIR } from "./name.js";
import { suggestGates } from "./config/suggest-gates.js";
import { configuredEnvNames, formatEnvReport } from "./config/env-report.js";
import { Orchestrator, type RunOutcome } from "./orchestrator/orchestrator.js";
import { DEFAULT_HOST, TrackerServer, isLoopbackBind } from "./server/server.js";
import { formatResult, integrationCheckout, runResult } from "./result/result.js";
import { applyEvent, foldEvents, healthStatusLines, integrationStatusLine, mergesSinceGreen, needsHumanFindings, needsYouCount, openHealthFindings, runSummaryOf, runTitleOf, wallTimeMs, type RunState } from "./state/run-state.js";
import { taskHandoffStatusNote } from "./state/task-handoff-display.js";
import { RunLockedError, RunStateUnreadableError, acquireLock, findRunSummary, listRuns, readManifest, releaseLock, runIsLive, runPaths, runsDir, scanRuns, type RunSummary } from "./state/run-store.js";
import { Launcher } from "./server/launch.js";
import { AnswerError, readInbox, submitAnswer, waitForApplied } from "./answers/inbox.js";
import { formatBlockers, needsYouLines } from "./answers/report.js";
import { SteerError, submitSteer, waitForSteer } from "./steering/inbox.js";
import { HumanMessageError, currentHumanMessages, formatHumanInbox, unreadHumanMessages } from "./human/messages.js";
import { pendingHumanAcks, submitHumanAck } from "./human/inbox.js";
import { MAX_SECRET_BYTES, checkRequestAction, installSecret, pendingRequestActions, runOwner, submitRequestAction, type RequestActionKind } from "./requests/inbox.js";
import { resolveDropPath } from "./requests/checks.js";
import { RequestError, formatRequests, openRequests } from "./requests/requests.js";
import { secretsDirOf } from "./orchestrator/requests.js";
import { efficiency, formatEfficiency } from "./state/efficiency.js";
import { ProjectCatalog } from "./projects/catalog.js";
import { ResourceMonitor } from "./projects/resources.js";
import { addProject, readRegistry, registerQuietly, registryPath, removeProject } from "./projects/registry.js";

const DEFAULT_PORT = 4317;
const DEFAULT_SERVE_PORT = 4318;
const STATUS_GOAL_CHARS = 80;
/** A run's state cannot be read: never the same as no run (see docs/troubleshooting.md). */
const EXIT_UNREADABLE = 3;
const EXIT_NO_RUN = 4;

/** There is no run, or no run with the id given. Exit code 4. */
class NoRunError extends ConfigError {}

const USAGE = `${PRODUCT_NAME} ${PRODUCT_VERSION} - multi-agent orchestration for long-running tasks

Usage:
  ${PRODUCT_NAME} init [--force]       Write ${STATE_DIR}/config.json with quality gates suggested from the
                                     checks the repository declares (package.json scripts, Makefile, ...)
  ${PRODUCT_NAME} run "<goal>"        Plan and run a goal in the current git repository
  ${PRODUCT_NAME} resume [run-id]      Resume a stopped or crashed run (default: latest)
  ${PRODUCT_NAME} ui                   Open the tracker for this repository's runs
  ${PRODUCT_NAME} serve [dir...]       Open the tracker for every project on this machine:
                                     registered projects, --root <dir> (repeatable; scans one
                                     level deep) and any dirs given. Port ${DEFAULT_SERVE_PORT} by default;
                                     --name sets the host name shown; --no-registry skips the registry;
                                     --include-loops also lists single-agent loop folders (.loop/);
                                     --allow-launch lets signed-in users start, stop and resume runs
                                     and add tasks from the dashboard (or OCTOSWARM_ALLOW_LAUNCH=1;
                                     off by default); --launch-root <dir> allows another folder
  ${PRODUCT_NAME} projects [list]      List registered projects (run registers its repository)
  ${PRODUCT_NAME} projects add [dir] [--name n] | remove <dir|name>
  ${PRODUCT_NAME} replay <run-dir>     Replay a recorded run (e.g. examples/demo)
  ${PRODUCT_NAME} runs                 List runs in this repository
  ${PRODUCT_NAME} status [run-id] [--json]
                                     Print a run summary (default: latest); --json prints one JSON
                                     object for scripts. Exits 3 if the run's state cannot be read,
                                     4 if there is no such run
  ${PRODUCT_NAME} blockers [--run id] [--notes]
                                     List blocked tasks and decisions waiting for you; --notes
                                     also lists notes (caveats and FYIs, no answer needed)
  ${PRODUCT_NAME} answer <task-id|decision> A|B|"<text>" [--requeue|--cancel] [--run id]
                                     Answer a blocked task, or a decision by its option letter or
                                     in your own words. A running run applies it now; otherwise
                                     resume applies it
  ${PRODUCT_NAME} steer <agent-id> "<text>" [--interrupt] [--run id]
                                     Message a running worker, managed agent or subagent. It reads
                                     the message after its next tool call (Claude Code, Codex) or
                                     when its turn is interrupted and resumed (other backends, and
                                     with --interrupt). "planner" as the agent sends feedback to
                                     the planner (see feedback)
  ${PRODUCT_NAME} inbox [--run id] [--unread] [--history] [--json]
                                     Messages agents sent you with message_human (findings,
                                     directions, handoffs, questions, alerts), newest first. A
                                     message with the same kind and title replaces an earlier one;
                                     --history also shows the replaced versions
  ${PRODUCT_NAME} inbox ack <id...>|--all [--run id]
                                     Mark messages read (the dashboard's Inbox does the same)
  ${PRODUCT_NAME} requests [--run id] [--open] [--json]
                                     Resources agents asked you for with request_resource
                                     (credentials, dataset access, compute, budget, tools, quota,
                                     actions): what, why, how, and the command that fulfills each
  ${PRODUCT_NAME} request fulfill <id> --from-file <path>|--stdin|--note "<text>" [--force] [--run id]
                                     Provide it: --from-file and --stdin install a file at the
                                     request's drop path (inside requests.secretsDir, mode 600, the
                                     run's user) without printing it; --stdin hides typed input.
                                     --note records what you did. --force replaces a settled one's file
  ${PRODUCT_NAME} request decline <id> --note "<why>" [--run id]
                                     Decline it; the planner goes on with the workaround
  ${PRODUCT_NAME} feedback "<text>" [--run id]
                                     Tell the planner something mid-run. Its next pass (at once,
                                     or right after the current one) forwards tailored messages to
                                     the running agents it affects, revises the plan and records
                                     lasting guidance in memory
  ${PRODUCT_NAME} result [run-id]      Where the finished project is and how to run it
  ${PRODUCT_NAME} clean [run-id|--all] Remove finished runs' worktrees; --branches also deletes
                                     their branches (the memory branch stays)
  ${PRODUCT_NAME} prune [--run id] [--dry-run]
                                     Remove the worktrees of abandoned attempts (failed or cancelled,
                                     not continued, nothing merged, no claims) and of merged tasks
                                     (prune.merged), and list their sizes; a running run's
                                     orchestrator does it. --dry-run only lists
  ${PRODUCT_NAME} export-otel <run-dir> [-o file] [--endpoint url]
  ${PRODUCT_NAME} doctor               Show what the planner can use: backends, working models, prices
  ${PRODUCT_NAME} env [--role r] [--backend b] [--show-values]
                                     Dry run: the variables each agent CLI (planner, critic, each
                                     worker profile) and gate command would get from config, the
                                     env file and aliases, and where each came from. --role picks
                                     planner, critic, gates or a role profile; --backend runs it
                                     on another backend. Values are masked unless --show-values
  ${PRODUCT_NAME} prompts [--init]     Show the prompt templates in use; --init copies them here to edit

Options (run/resume):
  --repo <dir>            Repository (default: cwd)
  --config <file>         Config file (default: .${PRODUCT_NAME}/config.json or ${PRODUCT_NAME}.config.json if present;
                          resume: the file the run started with)
  --planner <b:model>     Planner backend and model, e.g. codex:gpt-6-astra
  --worker <b:model>      Default worker backend and model, e.g. claude-code:claude-opus-5-5
  --workers <list>        Worker models the planner may use, e.g.
                          claude-code:claude-opus-5-5,claude-code:claude-sonnet-5-5
                          (it picks one per task by size and risk; the first is the default;
                          add notes per model with "workerPool" in the config)
  --escalation <list>     Models to escalate to when an attempt fails, weakest first, e.g.
                          cursor:grok-4.7-high-fast,claude-code:claude-sonnet-5-5,claude-code:claude-opus-5-5
                          (a retry runs on the entry after the failed attempt's model; config: "escalation")
  --goal-file <file>      Read the goal from a file (run), for goals too long for an argument
  --title <text>          Short title for the run (default: a "# Title" or "title:" line
                          in the goal, else the planner's title)
  --solo                  One worker on the whole goal, no planner
  --subagents <policy>    off | allowed (default) | encouraged
  --max-agents <n>        Stop starting planners/workers once n agents have spawned
  --max-depth <n>         Flag subagent nesting deeper than n (0 disables subagents)
  --wait-for-user         Let the planner leave a blocker for you and wait for your
                          answer instead of working around it (config: "waitForUser")
  --autonomous            Never ask you: the planner (or a spawned agent's parent)
                          answers agents' questions, records each decision and why, and
                          lists human-only needs as non-blocking operator items
                          (config: "autonomy": "full")
  --no-land               Keep the result on the integration branch instead of
                          fast-forwarding the starting branch when the run completes
  --keep-worktrees        Keep worktrees after a completed run (config: "cleanup")
  --push                  Push work-in-progress checkpoints and the integration and
                          memory branches to origin (config: "recovery.push")
  --close-ui              Stop the tracker when the run ends (default: keep serving;
                          a background run hands it to a detached "ui" process)
  --concurrency <n>       Most workers at once (default: no limit, every ready task starts)
  --gate <cmd>            Also run this command on each task branch before it merges
                          (repeatable; config: "gates")
  --completion-gate <cmd> Run this command on the integration branch before the run counts
                          as complete; a failure goes back to the planner (repeatable;
                          config: "completionGates")
  --max-cost <usd>        Stop gracefully when spend reaches this amount
  --max-hours <h>         Stop gracefully after this much wall time
  --max-tokens <n>        Stop gracefully after this many tokens
  --env-file <file>       Load API keys from this file (default: <repo>/.env)
  --port <n>              Tracker port (default ${DEFAULT_PORT}, serve ${DEFAULT_SERVE_PORT}; or OCTOSWARM_PORT); --no-ui to disable
  --host <addr>           Tracker interface (default 127.0.0.1; or OCTOSWARM_HOST). In a container use
                          0.0.0.0 and publish the port on the host's loopback (-p 127.0.0.1:4317:4317)
  --read-only             Tracker never accepts answers (or OCTOSWARM_READ_ONLY=1); ui, serve, run
  --open                  Open the tracker in a browser
  --claude-bin <path>     Claude Code executable (or OCTOSWARM_CLAUDE_BIN; default: claude on PATH)
  --codex-bin <path>      Codex executable (or OCTOSWARM_CODEX_BIN; default: codex on PATH)
  --cursor-bin <path>     Cursor CLI executable (or OCTOSWARM_CURSOR_BIN; default: agent on PATH)
  --gemini-bin <path>     Gemini CLI executable (or OCTOSWARM_GEMINI_BIN; default: gemini on PATH)
  --opencode-bin <path>   OpenCode executable (or OCTOSWARM_OPENCODE_BIN; default: opencode on PATH)
  Backends:              claude-code, codex, cursor, gemini-cli, opencode (any role)
  --no-preflight          Skip the one-word model probe before planning (doctor: --no-probe)
  --allow-unreadable      run: start even though the latest run's state cannot be read

Exit codes: 0 ok, 1 unexpected error, 2 usage or config error (or the run is locked),
3 a run's state cannot be read (not the same as no run: do not start a new one), 4 no such run.
`;

const OPTIONS = {
  repo: { type: "string" },
  config: { type: "string" },
  planner: { type: "string" },
  worker: { type: "string" },
  workers: { type: "string" },
  escalation: { type: "string" },
  solo: { type: "boolean" },
  title: { type: "string" },
  subagents: { type: "string" },
  "max-agents": { type: "string" },
  "max-depth": { type: "string" },
  "no-land": { type: "boolean" },
  "wait-for-user": { type: "boolean" },
  autonomous: { type: "boolean" },
  run: { type: "string" },
  requeue: { type: "boolean" },
  interrupt: { type: "boolean" },
  notes: { type: "boolean" },
  unread: { type: "boolean" },
  history: { type: "boolean" },
  "from-file": { type: "string" },
  stdin: { type: "boolean" },
  note: { type: "string" },
  cancel: { type: "boolean" },
  "keep-worktrees": { type: "boolean" },
  "close-ui": { type: "boolean" },
  push: { type: "boolean" },
  all: { type: "boolean" },
  branches: { type: "boolean" },
  "dry-run": { type: "boolean" },
  force: { type: "boolean" },
  concurrency: { type: "string" },
  gate: { type: "string", multiple: true },
  "completion-gate": { type: "string", multiple: true },
  "max-cost": { type: "string" },
  "max-hours": { type: "string" },
  "max-tokens": { type: "string" },
  "env-file": { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  "read-only": { type: "boolean" },
  "no-ui": { type: "boolean" },
  open: { type: "boolean" },
  "claude-bin": { type: "string" },
  "codex-bin": { type: "string" },
  "cursor-bin": { type: "string" },
  "gemini-bin": { type: "string" },
  "opencode-bin": { type: "string" },
  "no-preflight": { type: "boolean" },
  "allow-unreadable": { type: "boolean" },
  json: { type: "boolean" },
  "no-probe": { type: "boolean" },
  init: { type: "boolean" },
  output: { type: "string", short: "o" },
  endpoint: { type: "string" },
  root: { type: "string", multiple: true },
  name: { type: "string" },
  "no-registry": { type: "boolean" },
  "include-loops": { type: "boolean" },
  "goal-file": { type: "string" },
  "launch-record": { type: "string" },
  "allow-launch": { type: "boolean" },
  "launch-root": { type: "string", multiple: true },
  role: { type: "string" },
  backend: { type: "string" },
  "show-values": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

function numberFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new ConfigError(`--${name} must be a positive number`);
  return parsed;
}

function applyFlags(config: Config, flags: Flags): Config {
  if (flags.planner) {
    config.roles.planner = { ...config.roles.planner, ...parseRoleFlag(flags.planner) };
    markExplicit(config, "planner");
  }
  if (flags.worker) {
    config.roles.worker = { ...config.roles.worker, ...parseRoleFlag(flags.worker) };
    markExplicit(config, "worker");
  }
  if (flags.workers) applyWorkerPool(config, flags.workers);
  if (flags.escalation) applyEscalation(config, flags.escalation);
  if (flags.solo) config.solo = true;
  if (flags.subagents) {
    config.subagents = parseSubagentPolicy(flags.subagents);
    markExplicit(config, "subagents");
  }
  const maxAgents = numberFlag(flags["max-agents"], "max-agents");
  if (maxAgents) config.limits.maxAgents = Math.floor(maxAgents);
  if (flags["max-depth"] !== undefined) {
    const depth = Number(flags["max-depth"]);
    if (!Number.isInteger(depth) || depth < 0) throw new ConfigError("--max-depth must be a whole number >= 0");
    config.limits.maxDepth = depth;
  }
  if (flags["no-land"]) config.land = false;
  if (flags["wait-for-user"]) config.waitForUser = true;
  if (flags.autonomous) config.autonomy = "full";
  checkAutonomy(config);
  if (flags["keep-worktrees"]) config.cleanup = "never";
  if (flags.push) config.recovery.push = true;
  const concurrency = numberFlag(flags.concurrency, "concurrency");
  if (concurrency) {
    config.concurrency = Math.floor(concurrency);
    markExplicit(config, "concurrency");
  }
  const maxCost = numberFlag(flags["max-cost"], "max-cost");
  if (maxCost) config.budget.maxCostUsd = maxCost;
  const maxHours = numberFlag(flags["max-hours"], "max-hours");
  if (maxHours) config.budget.maxWallMinutes = maxHours * 60;
  const maxTokens = numberFlag(flags["max-tokens"], "max-tokens");
  if (maxTokens) config.budget.maxTokens = maxTokens;
  if (flags["no-preflight"]) config.preflight = false;
  for (const run of flags.gate ?? []) config.gates.push({ type: "command", run });
  for (const run of flags["completion-gate"] ?? []) config.completionGates.push({ type: "command", run });
  return config;
}

function loadEnv(repo: string, config: Config, flags: Flags): ResolvedEnv {
  const file = flags["env-file"] ? resolve(flags["env-file"]) : resolve(repo, config.env.file ?? ".env");
  if (flags["env-file"] && !existsSync(file)) throw new ConfigError(`Env file not found: ${file}`);
  const dotenv = loadDotenv(file);
  const env = resolveEnv(process.env, dotenv, config.env.aliases);
  if (env.aliased.length > 0) logger.info("Mapped key aliases", { variables: env.aliased.join(",") });
  const missing = missingReferences(config.env, env);
  if (missing.length > 0) throw new ConfigError(`Config env references variables that are not set:\n  ${missing.join("\n  ")}`);
  return env;
}

/** Config file, then flags, then env file and executable overrides: everything a command needs. */
function prepare(repo: string, flags: Flags): { config: Config; configPath?: string; env: ResolvedEnv } {
  const loaded = loadConfig(repo, flags.config);
  const config = applyFlags(loaded.config, flags);
  const env = loadEnv(repo, config, flags);
  const binaries = {
    "claude-code": flags["claude-bin"], codex: flags["codex-bin"], cursor: flags["cursor-bin"],
    "gemini-cli": flags["gemini-bin"], opencode: flags["opencode-bin"],
  };
  applyBinaryOverrides(config, binaries, env.env);
  applySandboxOverride(config, env.env);
  return { config, configPath: loaded.path, env };
}

function uiDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "ui"), join(here, "..", "dist", "ui")];
  return candidates.find((dir) => existsSync(join(dir, "index.html"))) ?? (candidates[0] as string);
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawn(command, [url], { stdio: "ignore", detached: true }).unref();
}

/** Flag, then OCTOSWARM_HOST, then loopback. */
function trackerHost(flags: Flags): string {
  return flags.host ?? (process.env.OCTOSWARM_HOST || DEFAULT_HOST);
}

function trackerReadOnly(flags: Flags): boolean {
  return flags["read-only"] === true || /^(1|true|yes)$/i.test(process.env.OCTOSWARM_READ_ONLY ?? "");
}

async function startTracker(
  flags: Flags,
  options: { repo?: string; runDirs?: string[]; catalog?: ProjectCatalog; mode: "live" | "replay"; path?: string; port?: number; launcher?: Launcher },
): Promise<TrackerServer> {
  const server = new TrackerServer({
    port: numberFlag(flags.port, "port") ?? numberFlag(process.env.OCTOSWARM_PORT || undefined, "port (OCTOSWARM_PORT)") ?? options.port ?? DEFAULT_PORT,
    host: trackerHost(flags),
    readOnly: trackerReadOnly(flags),
    uiDir: uiDir(),
    repo: options.repo,
    runDirs: options.runDirs,
    catalog: options.catalog,
    mode: options.mode,
    launcher: options.launcher,
  });
  const url = await server.listen();
  const target = `${url}${options.path ?? ""}`;
  process.stderr.write(`\n  Tracker: ${target}\n\n`);
  if (options.launcher) announceLaunch(options.launcher, url);
  if (flags.open) openBrowser(options.launcher?.signInPath() ? `${url}${options.launcher.signInPath()}` : target);
  return server;
}

/** Launching is on: how to sign in. The token also goes to a file only this user can read. */
function announceLaunch(launcher: Launcher, url: string): void {
  const home = process.env.OCTOSWARM_HOME ? resolve(process.env.OCTOSWARM_HOME) : join(homedir(), `.${PRODUCT_NAME}`);
  const file = join(home, "serve", `${new URL(url).port}.token`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${launcher.token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  process.stderr.write(
    [
      "  Starting runs from the dashboard is ON: signed-in users can start, stop and resume runs and add tasks.",
      `  Sign in (one-time link): ${url}${launcher.signInPath() ?? ""}`,
      `  Or paste the token in the dashboard: ${launcher.token}`,
      `  (also in ${file})`,
      "",
      "",
    ].join("\n"),
  );
}

/** `serve --allow-launch`, or OCTOSWARM_ALLOW_LAUNCH=1. */
function launchAllowed(flags: Flags): boolean {
  return flags["allow-launch"] === true || /^(1|true|yes)$/i.test(process.env.OCTOSWARM_ALLOW_LAUNCH ?? "");
}

function printOutcome(outcome: RunOutcome): void {
  const { state } = outcome;
  const done = Object.values(state.tasks).filter((task) => task.status === "done").length;
  process.stdout.write(
    [
      ``,
      `Run ${outcome.runId}: ${outcome.status} (${outcome.reason})`,
      `  tasks done: ${done}/${state.taskOrder.length}   agents: ${state.totals.spawned}   cost: $${state.totals.costUsd.toFixed(2)}`,
      ...(state.landed
        ? [`  landed on ${state.landed.branch} (${state.landed.toSha.slice(0, 8)})`]
        : [`  integration branch: ${outcome.integrationBranch}`, `  merge it with: git merge ${outcome.integrationBranch}`]),
      `  details: ${PRODUCT_NAME} result ${outcome.runId}`,
      ``,
    ].join("\n"),
  );
}

async function runOrchestrator(orchestrator: Orchestrator, flags: Flags, repo: string): Promise<void> {
  orchestrator.lock();
  const server = flags["no-ui"] ? undefined : await startTracker(flags, { repo, mode: "live", path: `/?run=${orchestrator.runId}` });
  const onSignal = (signal: NodeJS.Signals): void =>
    orchestrator.requestStop(signal === "SIGINT" ? "interrupted by user (Ctrl-C)" : `received ${signal}`, signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let finished = false;
  try {
    printOutcome(await orchestrator.execute());
    finished = true;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (!server || !finished || flags["close-ui"]) await server?.close();
  }
  if (server && finished && !flags["close-ui"]) await keepTracker(server, repo, trackerHost(flags), trackerReadOnly(flags));
}

/**
 * The finished run stays viewable: an interactive session keeps serving until Ctrl-C; a
 * background one hands the port to a detached `ui` process that outlives it.
 */
async function keepTracker(server: TrackerServer, repo: string, host: string, readOnly: boolean): Promise<void> {
  if (process.stdin.isTTY) {
    process.stderr.write(`  Tracker still serving at ${server.url ?? ""}; press Ctrl-C to exit.\n`);
    await serveUntilInterrupted(server);
    return;
  }
  const port = server.url ? new URL(server.url).port : String(DEFAULT_PORT);
  await server.close();
  const child = spawn(process.execPath, [process.argv[1] ?? "", "ui", "--repo", repo, "--port", port, "--host", host, ...(readOnly ? ["--read-only"] : [])], { detached: true, stdio: "ignore" });
  child.unref();
  logger.info("Tracker handed to a background ui process", { url: `${server.url ?? ""}/`, pid: child.pid, stop: `kill ${child.pid}` });
}

/** The goal from the command line or `--goal-file` (for goals too long for an argument). */
function readGoal(goal: string | undefined, flags: Flags): string {
  const file = flags["goal-file"];
  if (goal && file) throw new ConfigError("Give the goal as an argument or with --goal-file, not both");
  if (!file) {
    if (!goal) throw new ConfigError(`Usage: ${PRODUCT_NAME} run "<goal>" (or --goal-file <file>)`);
    return goal;
  }
  const path = resolve(file);
  if (!existsSync(path)) throw new ConfigError(`Goal file not found: ${path}`);
  const text = readFileSync(path, "utf8");
  if (!text.trim()) throw new ConfigError(`Goal file is empty: ${path}`);
  return text;
}

/**
 * Who started this session: the dashboard's launch record (`--launch-record`, written by
 * `serve --allow-launch`), else the local user. Recorded in run_started or run_resumed.
 */
function launchActor(flags: Flags, command: string): LaunchActor {
  const record = flags["launch-record"];
  if (record) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resolve(record), "utf8"));
    } catch (error) {
      throw new ConfigError(`Cannot read the launch record ${record}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const actor = typeof parsed === "object" && parsed !== null ? (parsed as { actor?: Record<string, unknown> }).actor : undefined;
    const text = (key: string): string | undefined => (typeof actor?.[key] === "string" ? (actor[key] as string) : undefined);
    return {
      via: "dashboard",
      user: text("user"),
      host: text("host"),
      client: text("client"),
      userAgent: text("userAgent"),
      launchId: text("launchId"),
      command: text("command") ?? command,
    };
  }
  let user: string | undefined;
  try {
    user = userInfo().username;
  } catch {
    user = process.env.USER;
  }
  return { via: "cli", user, host: hostname(), command };
}

async function commandRun(goalArg: string | undefined, flags: Flags): Promise<void> {
  const goal = readGoal(goalArg, flags);
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  // A supervisor that took an unreadable latest run for "no run" would start over beside it.
  if (!flags["allow-unreadable"]) listRuns(repo);
  const { config, configPath, env } = prepare(repo, flags);
  registerQuietly(repo);
  const launch = launchActor(flags, `${PRODUCT_NAME} run${flags["goal-file"] ? ` --goal-file ${flags["goal-file"]}` : ""}`);
  const orchestrator = await Orchestrator.create(goal, { repo, config, configPath, env, registry: new AdapterRegistry(config.backends), title: flags.title, launch });
  logger.info("Run created", { run: orchestrator.runId, dir: orchestrator.runDir });
  await runOrchestrator(orchestrator, flags, repo);
}

async function commandResume(runId: string | undefined, flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const id = runId ?? listRuns(repo).find((run) => run.status !== "completed" || run.statusInferred)?.runId;
  if (!id) throw new NoRunError("No resumable run found");
  // A run keeps the config it started with (a dashboard launch writes its own), unless --config says otherwise.
  const manifestPath = runPaths(join(runsDir(repo), id)).manifest;
  const started = !flags.config && existsSync(manifestPath) ? readManifest(runPaths(join(runsDir(repo), id))).configPath : undefined;
  const { config, configPath, env } = prepare(repo, started && existsSync(started) ? { ...flags, config: started } : flags);
  registerQuietly(repo);
  const launch = launchActor(flags, `${PRODUCT_NAME} resume ${id}`);
  const orchestrator = await Orchestrator.open(id, { repo, config, configPath, env, registry: new AdapterRegistry(config.backends), launch });
  await runOrchestrator(orchestrator, flags, repo);
}

async function serveUntilInterrupted(server: TrackerServer): Promise<void> {
  const signal = await new Promise<NodeJS.Signals>((resolveWait) => {
    process.once("SIGINT", () => resolveWait("SIGINT"));
    process.once("SIGTERM", () => resolveWait("SIGTERM"));
  });
  logger.info(`${signal === "SIGINT" ? "SIGINT (Ctrl-C)" : signal} received: stopping the tracker`, { url: server.url });
  await server.close();
}

async function commandUi(flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  await serveUntilInterrupted(await startTracker(flags, { repo, mode: "live" }));
}

async function commandServe(dirs: string[], flags: Flags): Promise<void> {
  const catalog = new ProjectCatalog({ registry: !flags["no-registry"], roots: flags.root ?? [], paths: dirs, hostName: flags.name, monitor: new ResourceMonitor(), loops: flags["include-loops"] === true });
  const projects = catalog.refs();
  process.stderr.write(`  ${projects.length === 1 ? "1 project" : `${projects.length} projects`}${flags.root?.length ? ` (watching ${flags.root.join(", ")})` : ""}\n`);
  let launcher: Launcher | undefined;
  if (launchAllowed(flags)) {
    if (trackerReadOnly(flags)) throw new ConfigError("--allow-launch and --read-only contradict each other; pick one");
    const host = trackerHost(flags);
    if (!isLoopbackBind(host)) logger.warn("Launching is on and the dashboard listens beyond loopback; launch requests are still only accepted for a loopback Host", { host });
    launcher = new Launcher({
      enabled: true,
      roots: [...(flags.root ?? []), ...(flags["launch-root"] ?? [])],
      cli: process.argv[1] ?? fileURLToPath(import.meta.url),
      projects: { paths: () => catalog.refs().map((ref) => ref.path), addPath: (path) => catalog.addPath(path) },
    });
  } else if (flags["launch-root"]?.length) {
    throw new ConfigError("--launch-root needs --allow-launch");
  }
  await serveUntilInterrupted(await startTracker(flags, { catalog, mode: "live", port: DEFAULT_SERVE_PORT, launcher }));
}

async function commandProjects(positionals: string[], flags: Flags): Promise<void> {
  const [action = "list", target] = positionals;
  if (action === "add") {
    const dir = resolve(target ?? ".");
    if (!existsSync(dir)) throw new ConfigError(`Not a directory: ${dir}`);
    const added = addProject(dir, { name: flags.name });
    process.stdout.write(`${added ? "Added" : "Already registered:"} ${dir}\n`);
    return;
  }
  if (action === "remove" || action === "rm") {
    if (!target) throw new ConfigError(`Usage: ${PRODUCT_NAME} projects remove <dir|name>`);
    const removed = removeProject(target);
    if (removed.length === 0) throw new ConfigError(`No registered project matches ${target}`);
    for (const entry of removed) process.stdout.write(`Removed ${entry.path}\n`);
    return;
  }
  if (action !== "list") throw new ConfigError(`Usage: ${PRODUCT_NAME} projects [list|add <dir>|remove <dir|name>]`);
  const entries = readRegistry();
  if (entries.length === 0) {
    process.stdout.write(`No registered projects (${registryPath()})\n`);
    return;
  }
  const width = Math.max(...entries.map((entry) => (entry.name ?? "").length), 0);
  for (const entry of entries) process.stdout.write(`${width > 0 ? `${(entry.name ?? "").padEnd(width)}  ` : ""}${entry.path}${existsSync(entry.path) ? "" : "  (missing)"}\n`);
}

async function commandReplay(dir: string | undefined, flags: Flags): Promise<void> {
  if (!dir) throw new ConfigError(`Usage: ${PRODUCT_NAME} replay <run-dir>`);
  const runDir = resolve(dir);
  const events = readEvents(runPaths(runDir).events);
  if (events.length === 0) throw new ConfigError(`No events.jsonl found in ${runDir}`);
  const state = foldEvents(events);
  await serveUntilInterrupted(await startTracker(flags, { runDirs: [runDir], mode: "replay", path: `/?run=${state.runId}&replay=1` }));
}

async function commandRuns(flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const { runs, unreadable } = scanRuns(repo);
  if (runs.length === 0 && unreadable.length === 0) {
    process.stdout.write(`No runs in ${runsDir(repo)}\n`);
    return;
  }
  const lines = [
    ...runs.map((run) => ({ startedAt: run.startedAt, text: `${run.runId}  ${run.status.padEnd(9)}  agents=${run.agents}  $${run.costUsd.toFixed(2)}  ${run.title}` })),
    ...unreadable.map((run) => ({ startedAt: run.startedAt, text: `${run.runId}  unreadable  ${run.error}` })),
  ].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const line of lines) process.stdout.write(`${line.text}\n`);
}

async function commandStatus(runId: string | undefined, flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  if (flags.json) return statusJson(repo, runId);
  const run = findRunSummary(repo, runId);
  if (!run) throw new NoRunError(runId ? `Run ${runId} not found` : "No runs in this repository");
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  const now = state.endedAt ?? new Date().toISOString();
  const summary = runSummaryOf(state);
  process.stdout.write(`${state.runId}  ${state.status}\n  title: ${runTitleOf(state)}\n${summary ? `  goal: ${summary.length > STATUS_GOAL_CHARS ? `${summary.slice(0, STATUS_GOAL_CHARS - 1)}\u2026` : summary}\n` : ""}`);
  if (state.status === "running") for (const line of healthStatusLines(state)) process.stdout.write(`${line}\n`);
  const cutOff = state.totals.cutOff > 0 ? `, ${state.totals.cutOff} cut off` : "";
  process.stdout.write(`  agents: ${state.totals.spawned} spawned, ${state.totals.active} active${cutOff}   cost: $${state.totals.costUsd.toFixed(2)}   wall: ${Math.round(wallTimeMs(state, now) / 60000)} min\n`);
  const resources = state.status === "running" ? resourcesLine(state) : undefined;
  if (resources) process.stdout.write(`${resources}\n`);
  for (const line of runawayLines(state)) process.stdout.write(`${line}\n`);
  const integration = integrationStatusLine(state);
  if (integration) process.stdout.write(`${integration}\n`);
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (task) {
      const handoff = taskHandoffStatusNote(task);
      process.stdout.write(`  ${task.status.padEnd(9)} ${id}  ${task.spec.title}${handoff ? `  ${handoff}` : ""}\n`);
    }
  }
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (agent?.status === "cut_off") process.stdout.write(`  cut off   ${id}  ${agent.title} (stopped when its parent finished)\n`);
  }
  for (const line of needsYouLines(state, readInbox(run.dir))) process.stdout.write(`${line}\n`);
  const unread = unreadHumanMessages(state.humanMessages, pendingHumanAcks(run.dir)).length;
  if (unread > 0) process.stdout.write(`  inbox: ${unread} unread message${unread === 1 ? "" : "s"} from agents (${PRODUCT_NAME} inbox)\n`);
  const requestsOpen = openRequests(state.resourceRequests).length;
  if (requestsOpen > 0) process.stdout.write(`  requests: ${requestsOpen} open resource request${requestsOpen === 1 ? "" : "s"} for you (${PRODUCT_NAME} requests)\n`);
  process.stdout.write(`${formatEfficiency(efficiency(state)).join("\n")}\n`);
  for (const choice of state.choices) process.stdout.write(`  ${choice.source === "user" ? "you asked" : "planner chose"}: ${choice.choice}${choice.reason ? ` (${choice.reason})` : ""}\n`);
}

/**
 * `status --json`: one object on stdout, whichever way it goes, for supervisors. `status` is the run's
 * (`running` while live or after a crash, see `live`), `unreadable` (exit 3) or `none` (exit 4).
 */
function statusJson(repo: string, runId: string | undefined): void {
  const write = (value: object, code: number) => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    process.exitCode = code;
  };
  let run: RunSummary | undefined;
  try {
    run = findRunSummary(repo, runId);
  } catch (error) {
    if (!(error instanceof RunStateUnreadableError)) throw error;
    return write({ status: "unreadable", runId: error.run.runId, dir: error.run.dir, error: error.run.error }, EXIT_UNREADABLE);
  }
  if (!run) return write({ status: "none", ...(runId ? { runId } : {}) }, EXIT_NO_RUN);
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  const tasks: Record<string, number> = {};
  for (const id of state.taskOrder) {
    const status = state.tasks[id]?.status;
    if (status) tasks[status] = (tasks[status] ?? 0) + 1;
  }
  write(
    {
      status: run.status,
      runId: run.runId,
      dir: run.dir,
      title: run.title,
      live: runIsLive(runPaths(run.dir)),
      ...(run.statusInferred ? { statusInferred: true } : {}),
      startedAt: state.startedAt,
      ...(state.endedAt ? { endedAt: state.endedAt } : {}),
      ...(state.finishReason ? { reason: state.finishReason } : {}),
      agents: { spawned: state.totals.spawned, active: state.totals.active },
      tasks,
      needsYou: needsYouCount(state),
      ...(state.humanMessages.length > 0 ? { inbox: { messages: currentHumanMessages(state.humanMessages).length, unread: unreadHumanMessages(state.humanMessages, pendingHumanAcks(run.dir)).length } } : {}),
      ...(state.resourceRequests.length > 0
        ? {
            requests: {
              total: state.resourceRequests.length,
              open: openRequests(state.resourceRequests).map(({ id, type, title, urgency, ts, agentId, taskId, dropPath, action, unblocks, satisfiedWhen, commands }) => ({ id, type, title, urgency, filedAt: ts, agentId, taskId, dropPath, action, unblocks, satisfiedWhen, commands })),
              settled: state.resourceRequests.filter((request) => request.status !== "open").map(({ id, title, status, resolvedAt, via, detail }) => ({ id, title, status, resolvedAt, via, detail })),
            },
          }
        : {}),
      costUsd: state.totals.costUsd,
      lastSeq: state.lastSeq,
      ...(state.resources?.reaps?.length
        ? { runaways: { stopped: state.resources.reaps.length, recent: state.resources.reaps.slice(-RUNAWAYS_SHOWN).reverse().map(({ ts, owner, agentId, taskId, kind, name, reason, bytes, limitBytes, durationMs }) => ({ ts, owner, agentId, taskId, kind, name, reason, bytes, limitBytes, durationMs })) } }
        : {}),
      ...(state.integrationGates.lastCheck || state.integrationGates.mode === "mergeInQueue"
        ? {
            integrationGates: {
              mode: state.integrationGates.mode,
              ...(state.integrationGates.lastGreenSha ? { lastGreenSha: state.integrationGates.lastGreenSha } : {}),
              mergesSinceGreen: mergesSinceGreen(state),
              running: state.integrationGates.running,
              ...(state.integrationGates.lastCheck ? { lastCheck: state.integrationGates.lastCheck } : {}),
              ...(state.integrationGates.lastBisect ? { lastBisect: state.integrationGates.lastBisect } : {}),
              ...(state.integrationGates.mode === "mergeInQueue"
                ? {
                    ...(state.integrationGates.promoted ? { promoted: state.integrationGates.promoted } : {}),
                    promotions: state.integrationGates.promotions,
                    failedInRow: state.integrationGates.failedInRow,
                    ...(state.integrationGates.lastFailure ? { lastFailure: state.integrationGates.lastFailure } : {}),
                    ...(state.integrationGates.hold ? { hold: state.integrationGates.hold } : {}),
                  }
                : {}),
            },
          }
        : {}),
      ...(state.health
        ? {
            health: {
              open: openHealthFindings(state).map(({ id, detector, severity, reason, since, subject, ts }) => {
                const escalation = state.health?.escalations?.[id];
                return { id, detector, severity, reason, since, subject, ts, ...(escalation ? { escalation } : {}) };
              }),
              ...(needsHumanFindings(state).length > 0 ? { needsHuman: needsHumanFindings(state).map((finding) => finding.id) } : {}),
              ...(state.resources?.concurrency?.limit !== undefined ? { workerLimit: state.resources.concurrency.limit } : {}),
            },
          }
        : {}),
    },
    0,
  );
}

/** The last recorded memory, disk and admission, e.g. "  resources: memory 19% of 57 GB, disk 313 GB free of 581 GB on /srv/repo, admission open". */
function resourcesLine(state: RunState): string | undefined {
  const latest = state.resources?.latest;
  if (!latest || latest.memory.limitBytes <= 0) return undefined;
  const parts = [`memory ${Math.round((latest.memory.usedBytes / latest.memory.limitBytes) * 100)}% of ${gb(latest.memory.limitBytes)} GB`];
  for (const disk of latest.disk ?? []) parts.push(`disk ${gb(disk.freeBytes)} GB free of ${gb(disk.totalBytes)} GB on ${disk.path}${disk.freeBytes < disk.floorBytes ? ` (under the ${gb(disk.floorBytes)} GB floor)` : ""}`);
  if (latest.gates) parts.push(`merge checks ${latest.gates.running} running, ${latest.gates.waiting} waiting (limit ${latest.gates.limit === 0 ? "none" : latest.gates.limit}${latest.gates.auto ? ", auto" : ""})`);
  parts.push(latest.level === "ok" ? "admission open" : `admission paused (${latest.level})`);
  return `  resources: ${parts.join(", ")}${latest.ts ? ` as of ${latest.ts.slice(11, 19)}Z` : ""}`;
}

async function findRun(flags: Flags, runId?: string): Promise<RunSummary> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const id = flags.run ?? runId;
  const run = findRunSummary(repo, id);
  if (!run) throw new NoRunError(id ? `Run ${id} not found` : "No runs in this repository");
  return run;
}

async function commandBlockers(runId: string | undefined, flags: Flags): Promise<void> {
  const run = await findRun(flags, runId);
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  process.stdout.write(formatBlockers(state, readInbox(run.dir), runIsLive(runPaths(run.dir)), { notes: flags.notes === true }));
}

/** `inbox`: agents' messages to the human, or `inbox ack` to mark them read. Acks still in the run's inbox count as read. */
async function commandInbox(positionals: string[], flags: Flags): Promise<void> {
  const [sub, ...ids] = positionals;
  const run = await findRun(flags, sub && sub !== "ack" ? sub : undefined);
  if (sub === "ack") {
    if (ids.length === 0 && !flags.all) throw new ConfigError(`Usage: ${PRODUCT_NAME} inbox ack <id...>|--all [--run <id>]`);
    let result: ReturnType<typeof submitHumanAck>;
    try {
      result = submitHumanAck(run.dir, flags.all ? "all" : ids, "cli");
    } catch (error) {
      if (error instanceof HumanMessageError) throw new ConfigError(error.message);
      throw error;
    }
    const count = result.request?.messageIds.length ?? 0;
    process.stdout.write(count === 0 ? "Nothing unread to mark.\n" : `Marked ${count} message${count === 1 ? "" : "s"} read${result.live ? "" : " (recorded in the log when the run resumes)"}.\n`);
    return;
  }
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  const pending = pendingHumanAcks(run.dir);
  if (flags.json) {
    const messages = flags.unread ? unreadHumanMessages(state.humanMessages, pending) : flags.history ? state.humanMessages : currentHumanMessages(state.humanMessages);
    const unread = unreadHumanMessages(state.humanMessages, pending).length;
    process.stdout.write(`${JSON.stringify({ runId: state.runId, unread, messages: [...messages].reverse().map((message) => ({ ...message, read: Boolean(message.readAt) || pending.has(message.id) })) })}\n`);
    return;
  }
  process.stdout.write(formatHumanInbox(state.humanMessages, { pendingAcks: pending, unreadOnly: flags.unread === true, history: flags.history === true, runId: state.runId }));
}

/** `requests`: what agents asked the human for. Actions still in the run's inbox show as pending. */
async function commandRequests(runId: string | undefined, flags: Flags): Promise<void> {
  const run = await findRun(flags, runId);
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  const pending = pendingRequestActions(run.dir);
  if (flags.json) {
    const requests = flags.open ? openRequests(state.resourceRequests) : state.resourceRequests;
    process.stdout.write(`${JSON.stringify({ runId: state.runId, open: openRequests(state.resourceRequests).length, requests: requests.map((request) => ({ ...request, ...(pending.has(request.id) ? { pending: pending.get(request.id)!.action } : {}) })) })}\n`);
    return;
  }
  const labels = new Map([...pending].map(([id, action]) => [id, action.action === "fulfill" ? "fulfilled" : "declined"]));
  process.stdout.write(formatRequests(state.resourceRequests, { runId: state.runId, openOnly: flags.open === true, pending: labels }));
}

/** Reads a secret from stdin: piped as is, or typed with echo off (Ctrl-D ends, Ctrl-C cancels). */
async function readSecretInput(): Promise<Buffer> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stdin) {
      size += (chunk as Buffer).length;
      if (size > MAX_SECRET_BYTES) throw new ConfigError(`The input is larger than ${MAX_SECRET_BYTES} bytes.`);
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }
  process.stderr.write("Paste or type the contents (hidden), then press Ctrl-D at the start of a line:\n");
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolveInput, reject) => {
    const bytes: number[] = [];
    const done = (error?: Error): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (error) {
        bytes.fill(0);
        reject(error);
      } else resolveInput(Buffer.from(bytes));
    };
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        if (byte === 4) return done();
        if (byte === 3) return done(new ConfigError("Cancelled; nothing was installed."));
        if (byte === 127 || byte === 8) bytes.pop();
        else bytes.push(byte === 13 ? 10 : byte);
        if (bytes.length > MAX_SECRET_BYTES) return done(new ConfigError(`The input is larger than ${MAX_SECRET_BYTES} bytes.`));
      }
    };
    stdin.on("data", onData);
  });
}

/** `request fulfill|decline <id>`: settle a request; fulfill can install a file at its drop path without printing it. */
async function commandRequest(positionals: string[], flags: Flags): Promise<void> {
  const [sub, id] = positionals;
  const usage = `Usage: ${PRODUCT_NAME} request fulfill <id> --from-file <path>|--stdin|--note "<text>" [--force] | request decline <id> --note "<why>" [--run <id>]`;
  if ((sub !== "fulfill" && sub !== "decline") || !id) throw new ConfigError(usage);
  const action: RequestActionKind = sub;
  const fromFile = flags["from-file"];
  const install = fromFile !== undefined || flags.stdin === true;
  if (fromFile !== undefined && flags.stdin) throw new ConfigError("Use --from-file or --stdin, not both.");
  if (action === "decline" && install) throw new ConfigError("A decline installs nothing; give a --note.");
  if (action === "fulfill" && !install && !flags.note) throw new ConfigError(usage);
  const run = await findRun(flags);
  const fail = (error: unknown): never => {
    if (error instanceof RequestError) throw new ConfigError(error.message);
    throw error;
  };
  let installed: string | undefined;
  try {
    const { request } = checkRequestAction(run.dir, { requestId: id, action, ...(flags.note ? { note: flags.note } : {}), force: flags.force === true });
    if (install) {
      if (!request.dropPath) throw new RequestError(`${request.id} has no drop path; it asks for an action. Do it, then: ${PRODUCT_NAME} request fulfill ${request.id} --note "<what you did>"`);
      const repo = await repoRoot(resolve(flags.repo ?? "."));
      const started = !flags.config && existsSync(runPaths(run.dir).manifest) ? readManifest(runPaths(run.dir)).configPath : undefined;
      const { config } = loadConfig(repo, flags.config ?? (started && existsSync(started) ? started : undefined));
      const secretsDir = secretsDirOf(repo, config.requests);
      const target = resolveDropPath(request.dropPath, secretsDir);
      let content: Buffer;
      if (fromFile !== undefined) {
        const source = resolve(fromFile);
        if (!existsSync(source) || !statSync(source).isFile()) throw new RequestError(`No file at ${source}`);
        if (statSync(source).size > MAX_SECRET_BYTES) throw new RequestError(`${source} is larger than ${MAX_SECRET_BYTES} bytes.`);
        content = readFileSync(source);
      } else content = await readSecretInput();
      try {
        const result = installSecret(target, content, { secretsDir, owner: runOwner(run.dir) });
        installed = `installed ${result.bytes} bytes at ${result.path} (mode 600)`;
      } finally {
        content.fill(0);
      }
      process.stdout.write(`Installed ${installed.slice("installed ".length)}. Its contents were not printed or logged.\n`);
    }
  } catch (error) {
    fail(error);
  }
  let result: ReturnType<typeof submitRequestAction> | undefined;
  try {
    result = submitRequestAction(run.dir, { requestId: id, action, ...(flags.note ? { note: flags.note } : {}), ...(installed ? { installed } : {}), force: flags.force === true }, "cli");
  } catch (error) {
    fail(error);
  }
  const outcome = action === "fulfill" ? "fulfilled" : "declined";
  process.stdout.write(`${id} ${outcome}${result!.live ? "; the run records it within a minute and tells the planner" : "; recorded in the log when the run resumes"}.\n`);
}

/** How long `answer` waits for a running orchestrator to confirm it applied the answer. */
const APPLY_WAIT_MS = 5_000;

async function commandAnswer(positionals: string[], flags: Flags): Promise<void> {
  const [target, ...words] = positionals;
  const text = words.join(" ");
  if (!target || !text.trim()) throw new ConfigError(`Usage: ${PRODUCT_NAME} answer <task-id|decision> A|B|"<text>" [--requeue|--cancel] [--run <id>]`);
  if (flags.requeue && flags.cancel) throw new ConfigError("Pass --requeue or --cancel, not both");
  const action = flags.requeue ? "requeue" : flags.cancel ? "cancel" : "note";
  const run = await findRun(flags);
  let submitted: ReturnType<typeof submitAnswer>;
  try {
    submitted = submitAnswer(run.dir, { target, text, action, source: "cli" });
  } catch (error) {
    if (error instanceof AnswerError) throw new ConfigError(error.message);
    throw error;
  }
  const { request, live } = submitted;
  const label = request.questionRef ?? request.taskId ?? target;
  if (request.option) process.stdout.write(`Picked ${request.text} for ${label}.\n`);
  if (!live) {
    process.stdout.write(`Saved the answer for ${label}. It applies when the run resumes: ${PRODUCT_NAME} resume ${run.runId}\n`);
  } else {
    const applied = await waitForApplied(run.dir, request.answerId, APPLY_WAIT_MS);
    if (!applied) process.stdout.write(`Sent the answer for ${label}; the running orchestrator applies it shortly.\n`);
    else if (applied.requested) process.stdout.write(`Recorded the answer for ${label} as a note: the task was no longer blocked, so it was not ${applied.requested === "requeue" ? "requeued" : "cancelled"}.\n`);
    else process.stdout.write(`Answered ${label}${applied.action === "requeue" ? "; the task is queued again" : applied.action === "cancel" ? "; the task is cancelled" : ""}.\n`);
  }
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  if (action === "note" && request.taskId && state.tasks[request.taskId]?.status === "blocked") {
    process.stdout.write(`${request.taskId} stays blocked until the planner acts on it; add --requeue to retry it with this answer.\n`);
  }
}

/** How long `steer` waits for a running orchestrator to hand the message to the agent. */
const STEER_WAIT_MS = 5_000;

async function commandSteer(positionals: string[], flags: Flags): Promise<void> {
  const [agentId, ...words] = positionals;
  const text = words.join(" ");
  if (!agentId || !text.trim()) throw new ConfigError(agentId === PLANNER_TARGET ? `Usage: ${PRODUCT_NAME} feedback "<text>" [--run <id>]` : `Usage: ${PRODUCT_NAME} steer <agent-id> "<text>" [--interrupt] [--run <id>]`);
  const run = await findRun(flags);
  let submitted: ReturnType<typeof submitSteer>;
  try {
    submitted = submitSteer(run.dir, { agentId, text, interrupt: flags.interrupt === true, source: "cli" });
  } catch (error) {
    if (error instanceof SteerError) throw new ConfigError(error.message);
    throw error;
  }
  const { request, live } = submitted;
  if (request.agentId === PLANNER_TARGET) {
    if (!live) process.stdout.write(`Saved your feedback for the planner (${request.steerId}). Its next pass reads it when you run ${PRODUCT_NAME} resume ${run.runId}\n`);
    else process.stdout.write(`Sent your feedback to the planner (${request.steerId}). It reads it in a planning pass that starts now, or right after the current one; follow it with ${PRODUCT_NAME} status or the dashboard.\n`);
    return;
  }
  if (!live) {
    process.stdout.write(`Saved the message for ${agentId}. The run is not running; the next attempt of its task reads it when you run ${PRODUCT_NAME} resume ${run.runId}\n`);
    return;
  }
  const steer = await waitForSteer(run.dir, request.steerId, STEER_WAIT_MS, "delivered");
  if (!steer) process.stdout.write(`Sent the message to ${agentId}; the running orchestrator delivers it shortly.\n`);
  else if (steer.status === "dropped") process.stdout.write(`Not delivered: ${steer.dropReason ?? "the agent is gone"}.\n`);
  else if (steer.status === "queued") process.stdout.write(`Queued for ${agentId} (${request.steerId}); it is delivered ${request.interrupt ? "when its turn stops" : "after its next tool call"}.\n`);
  else process.stdout.write(`Delivered to ${steer.deliveredTo ?? agentId} (${steer.method ?? "hook"}).\n`);
}

async function commandResult(runId: string | undefined, flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const runs = listRuns(repo);
  const run = runId ? findRunSummary(repo, runId) : (runs.find((item) => item.status === "completed") ?? runs[0]);
  if (!run) throw new NoRunError(runId ? `Run ${runId} not found` : "No runs in this repository");
  const state = foldEvents(readEvents(runPaths(run.dir).events));
  process.stdout.write(formatResult(await runResult(state, integrationCheckout(state.repo, state.runId))));
}

/** Removes worktrees (and with --branches, branches) of finished runs. Running runs need --force. */
async function commandClean(runId: string | undefined, flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const { config } = loadConfig(repo, flags.config);
  const runs = listRuns(repo);
  const targets = flags.all ? runs : runs.filter((item) => item.runId === (runId ?? runs[0]?.runId));
  if (targets.length === 0) throw new NoRunError(runId ? `Run ${runId} not found` : "No runs in this repository");
  for (const run of targets) {
    if (run.status === "running" && !flags.force) {
      process.stdout.write(`  skipped ${run.runId}: still running or crashed (resume it, or pass --force)\n`);
      continue;
    }
    const worktrees = await removeRunWorktrees(repo, join(resolve(repo, config.worktreeRoot), run.runId));
    const branches = flags.branches ? await deleteRunBranches(repo, run.runId, [`octoswarm/${run.runId}/memory`]) : [];
    process.stdout.write(`  ${run.runId}: removed ${worktrees.length} worktrees${flags.branches ? `, ${branches.length} branches` : ""}\n`);
  }
}

/** How long `prune` waits for a running orchestrator to take its request, then for the pass to finish. */
const PRUNE_TAKEN_MS = 5_000;
const PRUNE_RESULT_MS = 30 * 60_000;

/**
 * Lists abandoned attempts' and merged tasks' worktrees with their sizes, then removes them (merged
 * ones per `prune.merged`). A live run's orchestrator does the removal itself (it holds the run lock
 * and owns the event log); otherwise this takes the lock.
 */
async function commandPrune(runId: string | undefined, flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const run = await findRun(flags, runId);
  const paths = runPaths(run.dir);
  const started = !flags.config && existsSync(paths.manifest) ? readManifest(paths).configPath : undefined;
  const { config } = loadConfig(repo, flags.config ?? (started && existsSync(started) ? started : undefined));
  const worktreeRoot = join(resolve(repo, config.worktreeRoot), run.runId);
  const live = runIsLive(paths);
  const dryRun = flags["dry-run"] === true;
  if (!dryRun && !config.prune.enabled) throw new ConfigError("Pruning is off in this run's config (prune.enabled is false)");
  const host = (state: () => RunState, append?: (event: RunEventInput) => void) => ({ repo, runId: run.runId, worktreeRoot, state, append, by: "cli" as const, retentionDays: config.prune.branchRetentionDays, merged: config.prune.merged });

  let report: PruneReport;
  if (dryRun) {
    const state = foldEvents(readEvents(paths.events));
    report = await prunePass(host(() => state), { dryRun: true });
  } else if (live) {
    const request = submitPrune(run.dir);
    process.stdout.write(`${run.runId} is running; asking its orchestrator to prune...\n`);
    const answer = await waitForPruneResult(run.dir, request.id, { takenMs: PRUNE_TAKEN_MS, resultMs: PRUNE_RESULT_MS });
    if (!answer.taken) throw new ConfigError(`The running orchestrator did not take the request: it predates \`${PRODUCT_NAME} prune\`. Prune after the run stops, or resume it with this version. \`${PRODUCT_NAME} prune --dry-run\` shows what qualifies now.`);
    const result = answer.result as { report?: PruneReport; error?: string } | undefined;
    if (!result) throw new ConfigError("The orchestrator took the request but did not answer in time; check the run's log for attempt_pruned events.");
    if (result.error || !result.report) throw new ConfigError(`The orchestrator could not prune: ${result.error ?? "no report"}`);
    report = result.report;
  } else {
    acquireLock(paths);
    try {
      const events = readEvents(paths.events);
      const state = foldEvents(events);
      const log = new EventLog(paths.events, events);
      log.subscribe((event) => applyEvent(state, event));
      report = await prunePass(host(() => state, (event) => log.append(event)));
    } finally {
      releaseLock(paths);
    }
  }
  const total = await diskUsage(worktreeRoot);
  process.stdout.write(formatPruneReport(run.runId, report, total, dryRun));
}

function formatPruneReport(runId: string, report: PruneReport, totalBytes: number, dryRun: boolean): string {
  const lines = [`${runId}: ${report.abandonedAttempts} of ${report.attempts} worker attempts abandoned`];
  const width = Math.max(0, ...report.items.map((item) => item.taskId.length));
  for (const item of [...report.items].sort((a, b) => b.bytes - a.bytes)) {
    const size = item.bytes > 0 ? formatSize(item.bytes).padStart(8) : "".padStart(8);
    lines.push(`  ${item.status.padEnd(11)} ${item.taskId.padEnd(width)} ${size}  ${item.kind === "merged" ? "merged" : `${item.agentIds.length} attempt${item.agentIds.length === 1 ? "" : "s"}`}${item.why ? `: ${item.why}` : ""}`);
  }
  for (const branch of report.branches) lines.push(`  ${`branch ${branch.status}`.padEnd(11)} ${branch.branch}${branch.kind === "merged" ? " (merged)" : ""}${branch.why ? `: ${branch.why}` : ""}`);
  const count = report.items.filter((item) => item.status === (dryRun ? "would prune" : "pruned")).length;
  const cleaned = report.items.filter((item) => item.status === (dryRun ? "would clean" : "cleaned")).length;
  const cleanedText = cleaned > 0 ? `, ${dryRun ? "would clean" : "cleaned"} ${cleaned}` : "";
  lines.push(`${dryRun ? "Would free" : "Freed"} ${formatSize(report.bytes)} from ${count} worktree${count === 1 ? "" : "s"}${cleanedText}; worktrees under ${report.worktreeRoot} now use ${formatSize(totalBytes)}.`);
  if (dryRun && count + cleaned > 0) lines.push("Run without --dry-run to remove them; their branches are kept for prune.branchRetentionDays.");
  return `${lines.join("\n")}\n`;
}

async function commandExportOtel(dir: string | undefined, flags: Flags): Promise<void> {
  if (!dir) throw new ConfigError(`Usage: ${PRODUCT_NAME} export-otel <run-dir> [-o file] [--endpoint url]`);
  const payload = toOtlp(readEvents(runPaths(resolve(dir)).events));
  const body = JSON.stringify(payload);
  if (flags.endpoint) {
    const response = await fetch(`${flags.endpoint.replace(/\/$/, "")}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (!response.ok) throw new Error(`OTLP endpoint returned ${response.status}: ${await response.text()}`);
    process.stdout.write(`Exported ${payload.resourceSpans[0]?.scopeSpans[0]?.spans.length ?? 0} spans to ${flags.endpoint}\n`);
    return;
  }
  if (flags.output) writeFileSync(flags.output, body);
  else process.stdout.write(`${body}\n`);
}

const MCP_BACKENDS: readonly string[] = ["claude-code", "codex", "cursor", "gemini-cli", "opencode"];
function isMcpBackend(backend: string): backend is McpBackend {
  return MCP_BACKENDS.includes(backend);
}

/** The executable path, why it was chosen, and the PATH CLI it shadows. */
async function describeBinary(backend: string, command: string, settings: BackendSettings, env: EnvMap): Promise<string> {
  const path = resolveCommand(command, env) ?? command;
  const source = settings.commandSource === "flag" ? "command-line flag"
    : settings.commandSource === "env" ? BINARY_ENV_VARS[backend] ?? "environment"
    : settings.commandSource === "config" ? `backends.${backend}.command`
    : settings.commandSource === "octoswarm-tools" ? "Octoswarm tools install"
    : "PATH";
  const name = DEFAULT_COMMANDS[backend];
  if (source === "PATH" || !name) return `${path} (${source})`;
  const global = resolveCommand(name, env);
  if (!global || global === path) return `${path} (${source})`;
  const version = await commandVersion(global, env).catch(() => undefined);
  return `${path} (${source}; not ${global}${version ? ` ${version}` : ""} on PATH)`;
}

/** Shows what the planner will see: backends, models that pass a probe, prices, machine, bootstrap planner. */
async function commandDoctor(flags: Flags): Promise<void> {
  const repo = resolve(flags.repo ?? ".");
  const { config, configPath, env } = prepare(repo, flags);
  const registry = new AdapterRegistry(config.backends);
  process.stdout.write(`config: ${configPath ?? "(defaults)"}\n`);
  if (config.tests.fast.length > 0) process.stdout.write(`fast tests workers iterate with: ${config.tests.fast.map((command) => `\`${command}\``).join(", ")}\n`);
  if (mergeInQueue(config)) {
    process.stdout.write(`merge mode: mergeInQueue (branches merge into the queue with has-commits only)\n`);
    process.stdout.write(`gates before each promotion: ${describePromotion(config)}\n`);
  } else {
    process.stdout.write(`merge mode: gated\n`);
    process.stdout.write(`gates before each merge: ${describeGates(mergeGates(config))}\n`);
  }
  process.stdout.write(`completion gates before the run completes: ${describeGates(finalGates(config))}\n`);
  for (const warning of gateWarnings(config)) process.stdout.write(`  WARNING: ${warning}\n`);
  const keys = presentKeys(env.env, ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "CURSOR_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]);  process.stdout.write(`keys present (names only): ${keys.join(", ") || "none"}\n`);
  const configured = configuredEnvNames(config);
  process.stdout.write(`agent env from config: ${configured.length > 0 ? `${configured.join(", ")} (\`${PRODUCT_NAME} env\` shows who gets what)` : "none"}${config.env.inherit ? "" : "; host variables limited to the baseline and passthrough (env.inherit false)"}\n\n`);
  const backendEnv = (backend: string): EnvMap => scopedEnv(config.env, env, { backend }).env;

  const probeDir = mkdtempSync(join(tmpdir(), `${PRODUCT_NAME}-probe-`));
  let spent = 0;
  try {
    const catalog = await buildCatalog({
      registry,
      config,
      env: env.env,
      envFor: backendEnv,
      cwd: repo,
      rawDir: probeDir,
      probe: !flags["no-probe"],
      onProbe: (result) => {
        spent += result.costUsd ?? priceUsage(result.usage, adapterPricing(registry.get(result.backend), config.pricing, result.model)) ?? 0;
      },
    });
    for (const entry of catalog.backends) {
      process.stdout.write(`${entry.backend.padEnd(12)} ${entry.installed ? (entry.version ?? "") : "not installed"}  ${entry.command ?? ""}\n`);
      const adapter = registry.get(entry.backend);
      const settings = config.backends[entry.backend] ?? {};
      if (entry.installed && entry.command) {
        process.stdout.write(`  ${"binary".padEnd(22)} ${await describeBinary(entry.backend, entry.command, settings, backendEnv(entry.backend))}\n`);
        const models = new Set([...entry.models.map((model) => model.model), ...Object.values(config.roles).filter((role) => role.backend === entry.backend).map((role) => role.model)]);
        for (const model of models) {
          const required = requiredVersion(entry.backend, model, entry.version);
          if (required) process.stdout.write(`  WARNING: ${model} needs ${entry.backend} ${required} or newer; ${entry.command} is ${entry.version}. Install a newer CLI under ${octoswarmToolsDir(env.env) ?? "~/.octoswarm/tools"} or set backends.${entry.backend}.command; the global CLI is left as is.\n`);
        }
      }
      if (entry.installed && entry.command && isMcpBackend(entry.backend)) {
        const mcp = await describeMcp(entry.backend, settings, repo, backendEnv(entry.backend), entry.command, COORDINATION_SERVER_NAME);
        process.stdout.write(`  ${"mcp servers".padEnd(22)} ${formatMcpView(mcp, COORDINATION_SERVER_NAME)}\n`);
      }
      if (entry.installed && adapter.authStatus) process.stdout.write(`  ${"auth".padEnd(22)} ${await adapter.authStatus(backendEnv(entry.backend))}\n`);
      if (entry.accountModels) {
        const shown = entry.accountModels.slice(0, 12).join(", ");
        process.stdout.write(`  ${"account models".padEnd(22)} ${entry.accountModels.length}: ${shown}${entry.accountModels.length > 12 ? ", ..." : ""} (name one as ${entry.backend}:<id> in the goal to use it)\n`);
      }
      const { sandbox } = entry;
      for (const model of entry.models) {
        const line = model.status === "ok" ? "ok" : model.status === "unprobed" ? "not probed" : "FAILED";
        process.stdout.write(`  ${model.model.padEnd(22)} ${line}${model.detail ? ` (${model.detail})` : ""}\n`);
        if (model.failure && model.failure !== sandbox?.failure) process.stdout.write(`    ${describeBackendFailure(model.failure, entry.backend, model.model)}\n`);
      }
      if (sandbox) {
        const line = sandbox.status === "ok" ? "ok" : sandbox.status === "unverified" ? "not verified" : "FAILED";
        process.stdout.write(`  ${"sandbox".padEnd(22)} ${line} (shell command via ${sandbox.model}, ${sandbox.label}${sandbox.detail ? `: ${sandbox.detail}` : ""})\n`);
        if (sandbox.failure) process.stdout.write(`    ${describeBackendFailure(sandbox.failure, entry.backend, sandbox.model)}\n`);
      }
    }
    const { machine } = catalog;
    process.stdout.write(`\nmachine: ${machine.cpus} CPUs, ${machine.memoryGb} GB RAM, ${machine.freeDiskGb ?? "?"} GB free disk\n`);
    const identity = await gitIdentity(repo);
    const fallback = `${OCTOSWARM_IDENTITY.name} <${OCTOSWARM_IDENTITY.email}>`;
    if (identity.ident) {
      process.stdout.write(`git identity: ${identity.ident}${identity.missing.length > 0 ? ` (guessed by git; ${identity.missing.join(" and ")} not set)` : ""}\n`);
    } else if (identity.missing.length > 0) {
      process.stdout.write(`git identity: none (${identity.error}); runs set a repo-local ${fallback}\n`);
    } else {
      process.stdout.write(`git identity: unusable (${identity.error}); fix user.name / user.email before running\n`);
      process.exitCode = 1;
    }
    const planner = config.explicit.includes("planner")
      ? { runner: config.roles.planner, reason: "set on the command line or in the config" }
      : choosePlanner(catalog, config.catalog.plannerPreference ?? [config.roles.planner, ...PLANNER_PREFERENCE]);
    process.stdout.write(planner ? `planner: ${planner.runner.backend} / ${planner.runner.model} (${planner.reason})\n` : "planner: none available\n");
    process.stdout.write(`planner pass timeout: ${config.planning.timeoutMinutes} min (planning.timeoutMinutes); while a pass reads feedback, ${config.planning.feedbackHold === "all" ? "no task starts" : "only the tasks it names wait"} (planning.feedbackHold ${config.planning.feedbackHold})\n`);
    if (spent > 0) process.stdout.write(`probe spend: ~$${spent.toFixed(3)} (successful probes are cached for ${config.catalog.probeCacheHours}h)\n`);
    if (!planner || availableRunners(catalog).length === 0) process.exitCode = 1;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/** Dry run of the environment agent CLIs and gates would get; starts nothing. */
async function commandEnv(flags: Flags): Promise<void> {
  const repo = resolve(flags.repo ?? ".");
  const { config, configPath, env } = prepare(repo, flags);
  process.stdout.write(`config: ${configPath ?? "(defaults)"}\n\n`);
  process.stdout.write(formatEnvReport(config, env, { role: flags.role, backend: flags.backend, showValues: flags["show-values"] === true }));
}

/** Writes a starting config whose gates come from the checks the repository already declares. */
async function commandInit(flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  const suggestion = suggestGates(repo);
  const snippet = JSON.stringify({ gates: suggestion.gates, completionGates: suggestion.completionGates }, null, 2);
  const found = suggestion.sources.length > 0 ? `Found ${suggestion.sources.join("; ")}.` : "Found no test, lint or build commands to suggest; add your own.";
  const existing = CONFIG_FILENAMES.map((name) => join(repo, name)).find((path) => existsSync(path));
  if (existing && !flags.force) {
    process.stdout.write(`${found}\n${existing} already exists and was left as is. Suggested gates to add to it:\n\n${snippet}\n\nOr run \`${PRODUCT_NAME} init --force\` to replace it.\n`);
    return;
  }
  const target = existing ?? join(repo, STATE_DIR, "config.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${snippet}\n`);
  process.stdout.write(
    [
      found,
      `Wrote ${target}:`,
      "",
      snippet,
      "",
      `"gates" run on each task branch before it merges; "completionGates" run on the integration branch before the run counts as complete. A failing completion gate goes back to the planner. Edit the commands to match how you check this project, then run \`${PRODUCT_NAME} doctor\`.`,
      "",
    ].join("\n"),
  );
}

/** Lists the prompt templates in use; --init copies the shipped defaults into the repository to edit. */
async function commandPrompts(flags: Flags): Promise<void> {
  const repo = await repoRoot(resolve(flags.repo ?? "."));
  for (const name of TEMPLATE_NAMES) {
    const target = repoTemplatePath(repo, name);
    if (flags.init && !existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(shippedTemplatePath(name), target);
    }
    const loaded = loadTemplate(repo, name);
    process.stdout.write(`${name.padEnd(8)} ${loaded.custom ? "custom " : "default"} ${loaded.path}\n`);
  }
  if (!flags.init) process.stdout.write(`\nRun \`${PRODUCT_NAME} prompts --init\` to copy the defaults into ${STATE_DIR}/prompts/ and edit them.\n`);
}

async function main(): Promise<void> {
  const { values: flags, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true, args: process.argv.slice(2) });
  if (flags.version) {
    process.stdout.write(`${PRODUCT_VERSION}\n`);
    return;
  }
  const [command, arg] = positionals;
  if (!command || flags.help) {
    process.stdout.write(USAGE);
    return;
  }
  switch (command) {
    case "run":
      return commandRun(positionals.slice(1).join(" ") || undefined, flags);
    case "resume":
      return commandResume(arg, flags);
    case "ui":
      return commandUi(flags);
    case "serve":
      return commandServe(positionals.slice(1), flags);
    case "projects":
      return commandProjects(positionals.slice(1), flags);
    case "replay":
      return commandReplay(arg, flags);
    case "runs":
      return commandRuns(flags);
    case "status":
      return commandStatus(arg, flags);
    case "blockers":
      return commandBlockers(arg, flags);
    case "answer":
      return commandAnswer(positionals.slice(1), flags);
    case "steer":
      return commandSteer(positionals.slice(1), flags);
    case "feedback":
      return commandSteer([PLANNER_TARGET, ...positionals.slice(1)], flags);
    case "inbox":
      return commandInbox(positionals.slice(1), flags);
    case "requests":
      return commandRequests(arg, flags);
    case "request":
      return commandRequest(positionals.slice(1), flags);
    case "export-otel":
      return commandExportOtel(arg, flags);
    case "prompts":
      return commandPrompts(flags);
    case "result":
      return commandResult(arg, flags);
    case "clean":
      return commandClean(arg, flags);
    case "prune":
      return commandPrune(arg, flags);
    case "doctor":
      return commandDoctor(flags);
    case "env":
      return commandEnv(flags);
    case "init":
      return commandInit(flags);
    default:
      throw new ConfigError(`Unknown command "${command}". Run ${PRODUCT_NAME} --help.`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof RunStateUnreadableError || error instanceof EventLogUnreadableError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(EXIT_UNREADABLE);
  }
  if (error instanceof NoRunError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(EXIT_NO_RUN);
  }
  if (error instanceof ConfigError || error instanceof RunLockedError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  logger.error("Fatal error", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
  process.exit(1);
});
