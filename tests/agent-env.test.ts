import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEventSink, AgentRunRequest } from "../src/agents/adapter.js";
import { runCliAgent } from "../src/agents/process.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { configuredEnvNames, formatEnvReport } from "../src/config/env-report.js";
import { interpolate, missingReferences, resolveEnv, scopedEnv, secretValues, type EnvMap, type ResolvedEnv } from "../src/config/env.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { criticProfileName } from "../src/orchestrator/planning.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type PlanScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const SECRET = "ghp_s3cretValue_0123456789abcdef";

function load(raw: unknown): Config {
  return mergeConfig(DEFAULT_CONFIG, raw);
}

function base(host: EnvMap, file: EnvMap = {}): ResolvedEnv {
  return resolveEnv(host, file, {});
}

describe("env config", () => {
  it("parses every scope and keeps values out of role profiles and backend settings", () => {
    const config = load({
      env: {
        vars: { NODE_OPTIONS: "--max-old-space-size=4096", GITHUB_TOKEN: "${GH_PAT}" },
        passthrough: ["AWS_*"],
        agents: { worker: { vars: { WORKER_ONLY: "1" }, passthrough: ["GH_*"] }, critic: { vars: { CRITIC: "yes" } } },
        gates: { vars: { CI: "true" } },
      },
      backends: { codex: { extraArgs: ["-c", "x=1"], env: { OPENAI_BASE_URL: "https://proxy.example/v1" }, passthrough: ["OPENAI_ORG"] } },
      roles: { fast: { backend: "claude-code", model: "claude-sonnet-5-5", env: { FAST: "1", NODE_OPTIONS: null } } },
    });
    expect(config.env.vars).toEqual({ NODE_OPTIONS: "--max-old-space-size=4096", GITHUB_TOKEN: "${GH_PAT}" });
    expect(config.env.agents.worker).toEqual({ vars: { WORKER_ONLY: "1" }, passthrough: ["GH_*"] });
    expect(config.env.gates).toEqual({ vars: { CI: "true" }, passthrough: [] });
    expect(config.env.backends.codex).toEqual({ vars: { OPENAI_BASE_URL: "https://proxy.example/v1" }, passthrough: ["OPENAI_ORG"] });
    expect(config.env.profiles.fast).toEqual({ vars: { FAST: "1", NODE_OPTIONS: null }, passthrough: [] });
    expect(config.roles.fast).toEqual({ backend: "claude-code", model: "claude-sonnet-5-5", effort: undefined, extraArgs: undefined, description: undefined });
    expect(JSON.stringify(config.backends.codex)).not.toContain("proxy.example");
    expect(config.env.inherit).toBe(true);
    expect(configuredEnvNames(config)).toEqual(["CI", "CRITIC", "FAST", "GITHUB_TOKEN", "NODE_OPTIONS", "OPENAI_BASE_URL", "WORKER_ONLY"]);
    expect(DEFAULT_CONFIG.env.vars).toEqual({});
  });

  it("refuses OCTOSWARM_* variables at every scope", () => {
    for (const raw of [
      { env: { vars: { OCTOSWARM_AGENT_ID: "x" } } },
      { env: { vars: { octoswarm_run: "x" } } },
      { env: { agents: { worker: { vars: { OCTOSWARM_SHARD: "1" } } } } },
      { env: { gates: { vars: { OCTOSWARM_OWNER: "me" } } } },
      { env: { passthrough: ["OCTOSWARM_*"] } },
      { env: { aliases: { OCTOSWARM_HOME: "HOME" } } },
      { backends: { codex: { env: { OCTOSWARM_CODEX_BIN: "/bin/true" } } } },
      { roles: { fast: { backend: "codex", model: "m", env: { OCTOSWARM_RUN: "x" } } } },
    ]) {
      expect(() => load(raw), JSON.stringify(raw)).toThrow(/OCTOSWARM_\*/);
    }
  });

  it("validates names, values and references with clear errors", () => {
    expect(() => load({ env: { vars: { "1BAD": "x" } } })).toThrow(ConfigError);
    expect(() => load({ env: { vars: { "BAD-NAME": "x" } } })).toThrow(/not a valid variable name/);
    expect(() => load({ env: { vars: { PORT: 3000 } } })).toThrow(/must be a string \(quote numbers/);
    expect(() => load({ env: { vars: { A: "${unclosed" } } })).toThrow(/unclosed/);
    expect(() => load({ env: { vars: { A: "${not-a-name}" } } })).toThrow(/not a variable reference/);
    expect(() => load({ env: { passthrough: ["AWS-*"] } })).toThrow(/not a variable name or pattern/);
    expect(() => load({ env: { passthrough: "AWS_*" } })).toThrow(/must be an array/);
    expect(() => load({ env: { agents: { reviewer: { vars: {} } } } })).toThrow(/env.agents.reviewer is not an agent kind/);
    expect(() => load({ env: { agents: { worker: { env: {} } } } })).toThrow(/env.agents.worker.env is not a setting/);
    expect(() => load({ env: { variables: {} } })).toThrow(/env.variables is not a setting/);
    expect(() => load({ env: { inherit: "no" } })).toThrow(/env.inherit must be a boolean/);
    expect(load({ env: { vars: { A: "price: $$5, ${B:-none}" } } }).env.vars.A).toBe("price: $$5, ${B:-none}");
  });
});

describe("env resolution", () => {
  const config = load({
    env: {
      vars: { SHARED: "env.vars", LAYER: "env.vars", GITHUB_TOKEN: "${GH_PAT}", PATH: "/opt/tools:${PATH}" },
      agents: { worker: { vars: { LAYER: "agents.worker", WORKER_ONLY: "w" } }, planner: { vars: { LAYER: "agents.planner" } } },
      gates: { vars: { LAYER: "gates", SHARED: null } },
    },
    backends: { codex: { env: { LAYER: "backend", CODEX_ONLY: "c" } } },
    roles: { fast: { backend: "codex", model: "m", env: { LAYER: "profile", WORKER_ONLY: null } } },
  });
  const resolved = base({ PATH: "/usr/bin", HOME: "/home/me", LAYER: "host", ONLY_HOST: "h", SHARED: "host" }, { GH_PAT: SECRET, LAYER: "file", FROM_FILE: "f" });

  it("applies host < env file < env.vars < backend < agent kind < profile", () => {
    expect(resolved.env.LAYER).toBe("host");
    const host = scopedEnv(config.env, resolved, {});
    expect(host.env.LAYER).toBe("env.vars");
    expect(scopedEnv(config.env, resolved, { backend: "codex" }).env.LAYER).toBe("backend");
    const worker = scopedEnv(config.env, resolved, { kind: "worker", backend: "codex" });
    expect(worker.env.LAYER).toBe("agents.worker");
    expect(worker.sources.LAYER).toBe("env.agents.worker.vars");
    const fast = scopedEnv(config.env, resolved, { kind: "worker", backend: "codex", profile: "fast" });
    expect(fast.env.LAYER).toBe("profile");
    expect(fast.sources).toMatchObject({ LAYER: "roles.fast.env", CODEX_ONLY: "backends.codex.env", SHARED: "env.vars", FROM_FILE: "env file", ONLY_HOST: "host" });
    expect(fast.env.WORKER_ONLY).toBeUndefined();
    expect(fast.unset).toEqual([{ name: "WORKER_ONLY", source: "roles.fast.env" }]);
  });

  it("scopes per backend and per agent kind", () => {
    const planner = scopedEnv(config.env, resolved, { kind: "planner", backend: "claude-code", profile: "planner" });
    expect(planner.env).toMatchObject({ LAYER: "agents.planner", SHARED: "env.vars" });
    expect(planner.env.CODEX_ONLY).toBeUndefined();
    expect(planner.env.WORKER_ONLY).toBeUndefined();
    const gates = scopedEnv(config.env, resolved, { kind: "gates", backend: "codex", profile: "fast" });
    expect(gates.env.LAYER).toBe("gates");
    expect(gates.env.CODEX_ONLY).toBeUndefined();
    expect(gates.env.SHARED).toBeUndefined();
    expect(gates.env.GITHUB_TOKEN).toBe(SECRET);
  });

  it("interpolates ${NAME} from the host and env file", () => {
    const worker = scopedEnv(config.env, resolved, { kind: "worker" });
    expect(worker.env.GITHUB_TOKEN).toBe(SECRET);
    expect(worker.env.PATH).toBe("/opt/tools:/usr/bin");
    expect(interpolate("a $$ ${X:-dflt} ${Y:-} ${Z}", (name) => (name === "Z" ? "z" : undefined)).value).toBe("a $ dflt  z");
    expect(interpolate("${MISSING}", () => undefined).missing).toEqual(["MISSING"]);
    expect(missingReferences(config.env, resolved)).toEqual([]);
    const missing = missingReferences(config.env, base({ PATH: "/usr/bin" }));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("env.vars.GITHUB_TOKEN references ${GH_PAT}");
  });

  it("with inherit false passes only the baseline, the env file, aliases and passthrough", () => {
    const strict = load({
      env: { inherit: false, passthrough: ["AWS_*"], vars: { TOKEN_COPY: "${HOST_SECRET}" }, aliases: { ANTHROPIC_API_KEY: "ANTHROPIC_KEY" } },
      backends: { codex: { passthrough: ["OPENAI_ORG"] } },
      roles: { fast: { backend: "codex", model: "m", passthrough: ["FAST_*"] } },
    });
    const host = { PATH: "/usr/bin", HOME: "/h", LC_ALL: "C", AWS_REGION: "us-east-1", AWS_PROFILE: "dev", OPENAI_ORG: "org", FAST_FLAG: "1", HOST_SECRET: "hidden-value", UNRELATED: "x" };
    const env = resolveEnv(host, { FROM_FILE: "f", ANTHROPIC_KEY: "sk-ant-file-key" }, strict.env.aliases);
    const claude = scopedEnv(strict.env, env, { kind: "worker", backend: "claude-code" });
    expect(Object.keys(claude.env).sort()).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_KEY", "AWS_PROFILE", "AWS_REGION", "FROM_FILE", "HOME", "LC_ALL", "PATH", "TOKEN_COPY"]);
    expect(claude.env.TOKEN_COPY).toBe("hidden-value");
    expect(claude.sources).toMatchObject({ AWS_REGION: "host (env.passthrough)", ANTHROPIC_API_KEY: "alias", FROM_FILE: "env file", PATH: "host" });
    const codex = scopedEnv(strict.env, env, { kind: "worker", backend: "codex", profile: "fast" });
    expect(codex.env).toMatchObject({ OPENAI_ORG: "org", FAST_FLAG: "1" });
    expect(codex.sources.OPENAI_ORG).toBe("host (backends.codex.passthrough)");
    expect(codex.env.UNRELATED).toBeUndefined();
    expect(scopedEnv(strict.env, env, { kind: "gates" }).env.OPENAI_ORG).toBeUndefined();
  });

  it("collects credential values to redact, not ordinary ones", () => {
    const values = secretValues(config.env, base({ PATH: "/usr/bin", GIT_AUTHOR_NAME: "Jane Person", NPM_TOKEN: "npm_abcdefgh12" }, { GH_PAT: SECRET }));
    expect(values).toContain(SECRET);
    expect(values).toContain("npm_abcdefgh12");
    expect(values).not.toContain("Jane Person");
    expect(values).not.toContain("/usr/bin");
  });

  it("names the critic's profile", () => {
    const named = load({ roles: { review: { backend: "codex", model: "m" } }, planning: { criticModel: "review" } });
    expect(criticProfileName({ config: named })).toBe("review");
    expect(criticProfileName({ config: load({ planning: { criticModel: "codex:gpt-6-luna" } }) })).toBe("planner");
    expect(criticProfileName({ config: load({}) })).toBe("planner");
  });
});

describe("env redaction", () => {
  it("keeps redacted values out of appended events and what listeners see", () => {
    const dir = tempDir("octo-env-log-");
    const log = new EventLog(join(dir, "events.jsonl"));
    log.redact([SECRET, 'with "quotes" and \\ slash']);
    const seen: unknown[] = [];
    log.subscribe((event) => seen.push(event));
    log.append({ type: "message", agentId: "a", role: "assistant", text: `token is ${SECRET} and with "quotes" and \\ slash` });
    const text = readFileSync(join(dir, "events.jsonl"), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("quotes");
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    expect(readEvents(join(dir, "events.jsonl"))[0]).toMatchObject({ text: "token is [REDACTED] and [REDACTED]" });
  });

  it("keeps secrets out of an agent's raw log and error", async () => {
    const dir = tempDir("octo-env-raw-");
    const rawLogPath = join(dir, "raw.jsonl");
    const script = "console.log(JSON.stringify({ token: process.env.SECRET_TOKEN })); console.log('plain ' + process.env.SECRET_TOKEN); console.error('stderr ' + process.env.SECRET_TOKEN); process.exit(3)";
    const result = await runCliAgent(
      { command: process.execPath, args: ["-e", script] },
      { feed: () => [], finish: () => ({ finalText: "", ok: false }) },
      { agentId: "a", prompt: "", cwd: dir, model: "m", extraArgs: [], readOnly: true, allowSubagents: false, writableDirs: [], env: { PATH: process.env.PATH ?? "", SECRET_TOKEN: SECRET }, secrets: [SECRET], rawLogPath, signal: new AbortController().signal },
      () => undefined,
    );
    const raw = readFileSync(rawLogPath, "utf8");
    expect(raw).toContain("[REDACTED]");
    expect(raw).not.toContain(SECRET);
    expect(result.error).toContain("stderr [REDACTED]");
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-env-e2e-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

class RecordingAdapter extends FakeAdapter {
  readonly envs: { readOnly: boolean; env: EnvMap }[] = [];

  override async run(request: AgentRunRequest, onEvent: AgentEventSink) {
    this.envs.push({ readOnly: request.readOnly, env: request.env });
    return super.run(request, onEvent);
  }
}

describe("env in a run", () => {
  it("gives each agent and gate its scoped variables and never records a secret value", async () => {
    const repo = makeRepo();
    const plan: PlanScript = (revision) =>
      revision === 1
        ? { summary: "one", tasks: [{ id: "alpha", title: "Build alpha", objective: "Create alpha.txt", ownedPaths: ["alpha.txt"], dependsOn: [], definitionOfDone: ["alpha.txt exists"], profile: "fast" }] }
        : { summary: "done", goalComplete: true, tasks: [] };
    const adapter = new RecordingAdapter(plan, async (taskId, request, onEvent) => {
      onEvent({ kind: "tool_call", callId: "env-1", name: "Bash", input: "echo $GITHUB_TOKEN", files: [] });
      onEvent({ kind: "tool_result", callId: "env-1", ok: true, output: `${request.env.GITHUB_TOKEN}\n` });
      onEvent({ kind: "message", role: "assistant", text: `The token is ${request.env.GITHUB_TOKEN}` });
      return defaultWork(taskId, request, onEvent);
    });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const config = load({
      roles: { planner: { backend: "fake", model: "fake-planner" }, worker: { backend: "fake", model: "fake-worker" }, fast: { backend: "fake", model: "fake-fast", env: { PROFILE_VAR: "fast" } } },
      workerPool: ["worker", "fast"],
      concurrency: 1,
      preflight: false,
      catalog: { discover: [], models: {}, probeCacheHours: 0 },
      merge: { mode: "gated" },
      env: {
        vars: { GITHUB_TOKEN: "${GH_PAT}", PATH: "/opt/custom-tools:${PATH}" },
        agents: { worker: { vars: { WORKER_ONLY: "w" } }, planner: { vars: { PLANNER_ONLY: "p" } } },
        gates: { vars: { GATE_ONLY: "yes" } },
      },
      backends: { fake: { env: { BACKEND_VAR: "b" } } },
      gates: ["has-commits", 'test "$GATE_ONLY" = yes && test -z "$WORKER_ONLY" && test "$GITHUB_TOKEN" = "$EXPECTED" && echo "gate saw $GITHUB_TOKEN"'],
    });
    const env = resolveEnv({ PATH: process.env.PATH ?? "", EXPECTED: SECRET }, { GH_PAT: SECRET }, {});
    const orchestrator = await Orchestrator.create("Build alpha", { repo, config, env, registry });
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");

    const planner = adapter.envs.find((call) => call.readOnly)!.env;
    expect(planner).toMatchObject({ GITHUB_TOKEN: SECRET, PLANNER_ONLY: "p", BACKEND_VAR: "b" });
    expect(planner.WORKER_ONLY).toBeUndefined();
    expect(planner.PROFILE_VAR).toBeUndefined();
    const worker = adapter.envs.find((call) => !call.readOnly)!.env;
    expect(worker).toMatchObject({ GITHUB_TOKEN: SECRET, WORKER_ONLY: "w", BACKEND_VAR: "b", PROFILE_VAR: "fast" });
    expect(worker.PLANNER_ONLY).toBeUndefined();
    expect(worker.PATH).toContain("/opt/custom-tools:");
    expect(Object.keys(worker).some((name) => name.startsWith("OCTOSWARM_"))).toBe(true);

    const paths = runPaths(orchestrator.runDir);
    const events = readEvents(paths.events);
    expect(events.some((event) => event.type === "gate_result" && event.passed && event.gate.startsWith("command:"))).toBe(true);
    const everything = [readFileSync(paths.events, "utf8"), readFileSync(paths.manifest, "utf8"), ...readdirSync(paths.raw).map((file) => readFileSync(join(paths.raw, file), "utf8"))].join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).toContain("[REDACTED]");
    expect(everything).toContain("GITHUB_TOKEN");
  });
});

describe("octoswarm env report", () => {
  const config = load({
    env: { vars: { GITHUB_TOKEN: "${GH_PAT}", NODE_ENV: "test" }, passthrough: ["AWS_*"], gates: { vars: { CI: "1" } }, agents: { worker: { vars: { NODE_ENV: null } } } },
    roles: { fast: { backend: "codex", model: "m", env: { FAST: "1" } } },
    backends: { codex: { env: { OPENAI_BASE_URL: "https://proxy.example/v1" } } },
    workerPool: ["worker", "fast"],
  });
  const resolved = base({ PATH: "/usr/bin", HOME: "/h" }, { GH_PAT: SECRET });

  it("lists each agent and gate scope with sources and masked values", () => {
    const report = formatEnvReport(config, resolved);
    expect(report).toContain('planner: codex, profile "planner"');
    expect(report).toContain('critic: codex, profile "planner"');
    expect(report).toContain('worker: claude-code, profile "worker"');
    expect(report).toContain('worker: codex, profile "fast"');
    expect(report).toContain("gates: gate, test and check commands");
    expect(report).toMatch(/GITHUB_TOKEN\s+env\.vars\s+\*\*\*\*/);
    expect(report).toMatch(/OPENAI_BASE_URL\s+backends\.codex\.env\s+\*\*\*\*/);
    expect(report).toMatch(/FAST\s+roles\.fast\.env/);
    expect(report).toContain("- NODE_ENV removed by env.agents.worker.vars");
    expect(report).toMatch(/\+ 2 more from the host environment/);
    expect(report).toContain("passthrough lists only label them");
    expect(report).not.toContain(SECRET);
    expect(report).not.toContain("proxy.example");
  });

  it("narrows to one role and backend and shows values on request", () => {
    const report = formatEnvReport(config, resolved, { role: "fast", backend: "claude-code", showValues: true });
    expect(report).toContain('worker: claude-code, profile "fast"');
    expect(report).not.toContain("planner:");
    expect(report).not.toContain("OPENAI_BASE_URL");
    expect(report).toContain(SECRET);
    expect(formatEnvReport(config, resolved, { role: "gates" })).toMatch(/CI\s+env\.gates\.vars/);
    expect(() => formatEnvReport(config, resolved, { role: "reviewer" })).toThrow(/--role must be planner, critic, gates or a role profile/);
  });
});
