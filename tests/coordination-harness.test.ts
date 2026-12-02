import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter, AgentRunRequest, StreamParser } from "../src/agents/adapter.js";
import { runCliAgent } from "../src/agents/process.js";
import { startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { AgentRunner, type AgentLaunch, type RunCoordination } from "../src/orchestrator/agent-runner.js";
import { startCoordinationHooks } from "../src/git/coordination-hooks.js";
import { git } from "../src/git/git.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function until(check: () => boolean, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met before deadline");
    await delay(20);
  }
}

async function setup(realHooks = false) {
  const dir = mkdtempSync(join(tmpdir(), "octo-harness-"));
  const raw = join(dir, "raw");
  mkdirSync(raw);
  const log = new EventLog(join(dir, "events.jsonl"));
  const service = await startCoordinationService({ log, credentialDir: join(dir, "credentials") });
  cleanups.push(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }); });
  const hooks: RunCoordination["hooks"] = realHooks
    ? await startCoordinationHooks(service, join(dir, "hooks"))
    : { install: async () => ({ cleanup: async () => {}, retainForRecovery: () => {} }), close: async () => {} };
  cleanups.push(() => hooks.close());
  const runner = new AgentRunner(log, raw, Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), {}, () => ({ service, hooks, configRoot: join(dir, "configs") }));
  const launch = (agentId = "worker", cwd = dir): AgentLaunch => ({
    agentId, parentId: "orchestrator", role: "worker", title: agentId,
    profile: { backend: "script", model: "offline" }, prompt: "Do work", cwd,
    readOnly: false, allowSubagents: true, writableDirs: [], timeoutMs: 10_000,
  });
  return { dir, log, service, runner, launch };
}

function parser(): StreamParser {
  return { feed: (record) => [{ kind: "message", role: "assistant", text: JSON.stringify(record) }], finish: () => ({ ok: true, finalText: "done" }) };
}

function adapter(script: string, inspect?: (request: AgentRunRequest) => void, command = process.execPath): AgentAdapter {
  return {
    name: "script", version: async () => "offline",
    run: async (request, sink) => {
      inspect?.(request);
      return runCliAgent({ command, args: ["--input-type=module", "-e", script], env: request.coordination?.stdio?.env }, parser(), request, sink);
    },
  };
}

// Real child talks to the authoritative MCP endpoint; nothing polls inbox or claims implicitly.
const mcpPrelude = `
import { readFileSync } from 'node:fs';
const token = readFileSync(process.env.OCTOSWARM_COORDINATION_TOKEN_FILE, 'utf8').trim();
async function call(name, args = {}) {
  const response = await fetch(process.env.OCTOSWARM_COORDINATION_URL, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
  const body = await response.json();
  if (!response.ok || body.error || body.result.isError) throw Error(JSON.stringify(body));
  return JSON.parse(body.result.content[0].text);
}
`;

function active(service: CoordinationService, target = "shared file.txt") { return service.coordinator.whoHas(target); }

describe("coordination process lifecycle", () => {
  it("heartbeats idle short leases, releases on SIGKILL, and revokes the parent identity", async () => {
    const { runner, service, launch, log } = await setup();
    let request!: AgentRunRequest;
    const controller = new AbortController();
    const run = runner.run(adapter(mcpPrelude + `await call('claim', { target: 'shared file.txt', ttlSeconds: 1, exclusive: true }); console.log(JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000);`, (r) => { request = r; }), launch(), controller.signal);
    cleanups.push(async () => { controller.abort(); await run; });
    await until(() => readEvents(log.path).some((e) => e.type === "message"));
    const message = readEvents(log.path).find((e) => e.type === "message");
    const pid = JSON.parse(message?.type === "message" ? message.text : "{}").pid as number;
    await delay(1800);
    expect(active(service)).toHaveLength(1);
    expect(readEvents(log.path).some((e) => e.type === "lease_renewed" && e.by === "heartbeat")).toBe(true);
    process.kill(pid, "SIGKILL");
    await until(() => active(service).length === 0, 1500);
    expect((await run).result.ok).toBe(false);
    expect(service.coordinator.authenticate(request.coordination!.token)).toBeUndefined();
    expect(existsSync(request.coordination!.configDir)).toBe(false);
    expect(readEvents(log.path).filter((e) => e.type === "lease_released")).toHaveLength(1);
    expect(readEvents(log.path).some((e) => e.type === "message_read")).toBe(false);
  });

  it("releases on exit before inherited stdout closes", async () => {
    const { runner, service, launch } = await setup();
    let settled = false;
    const run = runner.run(adapter(mcpPrelude + `
      import { spawn } from 'node:child_process';
      await call('claim', { target: 'shared file.txt', ttlSeconds: 60, exclusive: true });
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: ['ignore', process.stdout, process.stderr], detached: true }).unref();
      setTimeout(() => process.exit(0), 150);
    `), launch(), new AbortController().signal).then((r) => { settled = true; return r; });
    await until(() => active(service).length === 1);
    await until(() => active(service).length === 0, 1500);
    expect(settled).toBe(false);
    expect((await run).result.ok).toBe(true);
  });

  it("kills a tool that ignores SIGTERM when its owning parent exits", async () => {
    const { runner, service, launch, log } = await setup();
    const controller = new AbortController();
    const run = runner.run(adapter(`
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log(JSON.stringify({pid:process.pid})); setInterval(() => {}, 1000);'], {stdio: ['ignore', process.stdout, process.stderr]});
      setInterval(() => {}, 1000);
    `, (r) => { service.coordinator.claim(r.agentId, "shared file.txt", 60, true); }), launch(), controller.signal);
    cleanups.push(async () => { controller.abort(); await run; });
    await until(() => readEvents(log.path).some((event) => event.type === "message"));
    const message = readEvents(log.path).find((event) => event.type === "message");
    const pid = JSON.parse(message?.type === "message" ? message.text : "{}").pid as number;
    controller.abort();
    await run;
    expect(active(service)).toHaveLength(0);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });

  it("keeps leases during timeout grace then releases after forced termination", async () => {
    const { runner, service, launch } = await setup();
    const options = launch();
    options.timeoutMs = 500;
    const run = runner.run(adapter(`process.on('SIGTERM', () => {});` + mcpPrelude + `await call('claim', {target:'shared file.txt', ttlSeconds:2, exclusive:true}); setInterval(() => {}, 1000);`), options, new AbortController().signal);
    await until(() => active(service).length === 1);
    await delay(3000);
    expect(active(service)).toHaveLength(1);
    expect((await run).result.timedOut).toBe(true);
    expect(active(service)).toHaveLength(0);
  }, 40_000);

  it("redacts the launch credential from stream logs and error summaries", async () => {
    const { runner, launch, log } = await setup();
    let request!: AgentRunRequest;
    const outcome = await runner.run(adapter(mcpPrelude + `console.log(JSON.stringify({ secret: token })); console.error(token); process.exit(1);`, (r) => { request = r; }), launch(), new AbortController().signal);
    expect(outcome.result.error).toContain("[REDACTED]");
    expect(readFileSync(log.path, "utf8")).not.toContain(request.coordination!.token);
    expect(readFileSync(request.rawLogPath, "utf8")).not.toContain(request.coordination!.token);
  });

  it("keeps a recovery backup when adapter cleanup cannot restore project settings", async () => {
    const { runner, launch } = await setup();
    let directory = "";
    const failure: AgentAdapter = {
      name: "cleanup-failure", version: async () => "offline",
      run: async (request) => {
        directory = request.coordination!.configDir;
        writeFileSync(join(directory, "cursor-project-recovery.json"), "original project settings");
        throw new Error("Project config changed; original settings need recovery");
      },
    };
    await expect(runner.run(failure, launch(), new AbortController().signal)).rejects.toThrow("original settings need recovery");
    expect(readFileSync(join(directory, "cursor-project-recovery.json"), "utf8")).toBe("original project settings");
  });

  it.each(["abort", "timeout", "spawn-error", "adapter-error", "pre-abort"])("cleans ownership and timers after %s", async (mode) => {
    const { runner, service, launch, log } = await setup();
    const controller = new AbortController();
    let request!: AgentRunRequest;
    const inspect = (r: AgentRunRequest) => {
      request = r;
      service.coordinator.claim(r.agentId, "shared file.txt", 1, true);
      if (mode === "adapter-error") throw new Error("adapter exception");
    };
    if (mode === "pre-abort") controller.abort();
    const options = launch();
    if (mode === "timeout") options.timeoutMs = 150;
    const run = runner.run(adapter("setInterval(() => {}, 1000)", inspect, mode === "spawn-error" ? "/nonexistent/octoswarm-test" : process.execPath), options, controller.signal);
    if (mode === "abort") { await until(() => active(service).length === 1); controller.abort(); }
    if (mode === "adapter-error") await expect(run).rejects.toThrow("adapter exception");
    else {
      const result = (await run).result;
      expect(result.ok).toBe(false);
      if (mode === "timeout") expect(result.timedOut).toBe(true);
      if (mode.includes("abort")) expect(result.aborted).toBe(true);
    }
    expect(active(service)).toHaveLength(0);
    expect(service.coordinator.authenticate(request.coordination!.token)).toBeUndefined();
    const count = readEvents(log.path).length;
    await delay(650);
    expect(readEvents(log.path)).toHaveLength(count);
  });

  it("parks replayed leases on resume without consuming unread mail", async () => {
    const { service, log, dir } = await setup();
    service.registerAgent("worker");
    const claim = service.coordinator.claim("worker", "shared file.txt", 60, true);
    service.coordinator.send("orchestrator", "worker", "pending", "resume keeps this unread");
    await service.close({ releaseLeases: false });
    const events = readEvents(log.path);
    const resumed = await startCoordinationService({ log: new EventLog(log.path, events), events, credentialDir: join(dir, "resume") });
    cleanups.push(() => resumed.close());
    resumed.registerAgent("worker");
    expect(active(resumed).map((lease) => lease.leaseId)).toEqual([claim.leaseId]);
    expect(() => resumed.coordinator.renew("worker", claim.leaseId)).toThrow(/earlier process session/);
    expect(readEvents(log.path).some((e) => e.type === "message_read")).toBe(false);
    expect(resumed.coordinator.inbox("worker")).toHaveLength(1);
  });
});

describe("offline launched-agent coordination and commit enforcement", () => {
  it("blocks a real competing commit until its owning subprocess exits", async () => {
    const { dir, log, runner, service, launch } = await setup(true);
    const repo = join(dir, "repo");
    const other = join(dir, "other");
    mkdirSync(repo);
    await git(repo, ["init", "-q", "-b", "main"]);
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "init"]);
    await git(repo, ["worktree", "add", "-qb", "other", other]);
    const ownerStop = new AbortController();
    const owner = runner.run(adapter(mcpPrelude + `await call('send', { to: 'orchestrator', subject: 'status', body: 'claimed soon' }); await call('inbox'); const lease = await call('claim', { target: 'shared file.txt', ttlSeconds: 60, exclusive: true }); await call('renew', { claimId: lease.leaseId }); await call('who_has', { pathOrTask: 'shared file.txt' }); const temporary = await call('claim', { target: 'temporary', ttlSeconds: 60, exclusive: true }); await call('release', { claimId: temporary.leaseId }); setInterval(() => {}, 1000);`), launch("owner", repo), ownerStop.signal);
    cleanups.push(async () => { ownerStop.abort(); await owner; });
    await until(() => active(service).length === 1);
    writeFileSync(join(other, "shared file.txt"), "a change\n");
    await git(other, ["add", "shared file.txt"]);
    const gitScript = `import { execFileSync } from 'node:child_process'; try { execFileSync('git', ['-c','user.name=t','-c','user.email=t@t','commit','-qm','worker commit'], { stdio: 'pipe' }); } catch(e) { process.stderr.write(e.stderr); process.exit(1); }`;
    const blocked = await runner.run(adapter(gitScript), launch("contender", other), new AbortController().signal);
    expect(blocked.result.ok).toBe(false);
    expect(blocked.result.error).toContain("owner");
    expect(blocked.result.error).toContain("shared file.txt");
    expect(readEvents(log.path).some((e) => e.type === "commit_rejected" && e.agentId === "contender")).toBe(true);
    ownerStop.abort();
    await owner;
    expect(active(service)).toHaveLength(0);
    const allowed = await runner.run(adapter(gitScript), launch("contender-2", other), new AbortController().signal);
    expect(allowed.result.ok).toBe(true);
    expect(await git(other, ["show", "HEAD:shared file.txt"])).toBe("a change");
    expect(await git(other, ["status", "--porcelain"])).toBe("");
  });
});
