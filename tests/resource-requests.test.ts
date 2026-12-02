import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { inboxDir, readInbox } from "../src/answers/inbox.js";
import { DEFAULT_CONFIG, loadConfig, type RequestsConfig } from "../src/config/config.js";
import { startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEventInput, TaskSpec } from "../src/events/types.js";
import { evaluateHealth } from "../src/orchestrator/health.js";
import { ResourceRequests, requestsNote } from "../src/orchestrator/requests.js";
import { fileCheck, isInside, resolveDropPath, runCheck, withoutSecretsLocation } from "../src/requests/checks.js";
import { installSecret, pendingRequestActions, readRequestActions, submitRequestAction } from "../src/requests/inbox.js";
import { RequestError, expandVars, formatRequests, looksSecret, requestCommands, validateRequest, type RequestInput } from "../src/requests/requests.js";
import { applyEvent, createRunState, foldEvents } from "../src/state/run-state.js";
import { liteSnapshotOf, snapshotOf } from "../src/state/snapshot.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);

const spec = (id: string): TaskSpec => ({ id, title: `Do ${id}`, objective: id, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 });

/** A run whose log has tasks `hcp` (blocked, by worker hcp-a1) and `aomic` (pending), with the state folded live. */
function run(options: { config?: Partial<RequestsConfig>; env?: Record<string, string> } = {}) {
  const repo = realpathSync(tempDir("requests-"));
  const runDir = join(repo, ".octoswarm", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const log = new EventLog(join(runDir, "events.jsonl"));
  const state = createRunState();
  log.subscribe((event) => applyEvent(state, event));
  const inputs: RunEventInput[] = [
    { type: "run_started", runId: "r1", goal: "Study things", repo, integrationBranch: "octoswarm/r1/integration", baseSha: "abc", budget: {} },
    { type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", tasks: [spec("hcp"), spec("aomic")], added: ["hcp", "aomic"], cancelled: [], goalComplete: false },
    { type: "task_status", taskId: "hcp", status: "queued" },
    { type: "task_status", taskId: "hcp", status: "running", agentId: "hcp-a1", attempt: 1 },
    { type: "agent_spawned", agentId: "hcp-a1", parentId: "orchestrator", role: "worker", backend: "fake", model: "m", title: "HCP", taskId: "hcp" },
    { type: "agent_spawned", agentId: "planner-2", parentId: "orchestrator", role: "planner", backend: "fake", model: "m", title: "Plan" },
  ];
  for (const input of inputs) log.append(input);
  const secretsDir = join(repo, "secrets");
  const triggers: string[] = [];
  const config: RequestsConfig = { ...DEFAULT_CONFIG.requests, secretsDir, checkMinutes: 5, ...options.config };
  let now = Date.now();
  const service = new ResourceRequests({
    state,
    log,
    runDir,
    repo,
    config,
    notify: { maxPerHour: 0 },
    env: () => ({ SECRETS: secretsDir, ...options.env }),
    cwd: () => repo,
    setTaskStatus: (taskId, status, extra) => log.append({ type: "task_status", taskId, status, ...extra }),
    trigger: (text) => triggers.push(text),
    now: () => now,
  });
  const block = () => {
    log.append({ type: "blocked", taskId: "hcp", agentId: "hcp-a1", reason: "needs HCP keys" });
    log.append({ type: "task_status", taskId: "hcp", status: "blocked", reason: "needs HCP keys" });
  };
  return { repo, runDir, log, state, service, secretsDir, triggers, advance: (ms: number) => (now += ms), block };
}

const hcp = (extra: Partial<RequestInput> = {}): RequestInput => ({
  type: "credential",
  title: "HCP Open Access S3 credentials",
  why: "PTN1200 netmats live in s3://hcp-openaccess.",
  provide: "An env file with AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY issued by ConnectomeDB.",
  dropPath: "$SECRETS/hcp-aws.env",
  workaround: "AOMIC is the primary cohort.",
  triedAlready: "Searched OpenNeuro and BALSA for an open copy of the netmats; none is public.",
  ...extra,
});

describe("resource requests: validation", () => {
  it("requires the what, why, how and workaround, and checks types and checks", () => {
    expect(validateRequest(hcp({ title: "  HCP \n keys " }))).toMatchObject({ type: "credential", title: "HCP keys", urgency: "normal", unblocks: [], satisfiedWhen: [] });
    expect(() => validateRequest(hcp({ type: "money" }))).toThrow(/type must be one of/);
    expect(() => validateRequest(hcp({ urgency: "now" }))).toThrow(/urgency/);
    expect(() => validateRequest(hcp({ dropPath: undefined }))).toThrow(/dropPath .* or action/);
    expect(validateRequest(hcp({ dropPath: undefined, action: "Accept the terms" })).action).toBe("Accept the terms");
    expect(() => validateRequest(hcp({ workaround: " ", triedAlready: "t" }))).toThrow(/workaround is required/);
    expect(() => validateRequest(hcp({ triedAlready: " " }))).toThrow(/triedAlready is required/);
    expect(validateRequest(hcp()).triedAlready).toContain("OpenNeuro");
    expect(() => validateRequest(hcp({ satisfiedWhen: [{ fileExists: "/a", envVar: "B" }] }))).toThrow(/exactly one/);
    expect(() => validateRequest(hcp({ satisfiedWhen: [{ envVar: "KEY=abc" }] }))).toThrow(/variable name/);
  });

  it("refuses text that looks like a secret value, not text that talks about one", () => {
    expect(looksSecret("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY lines")).toBe(false);
    expect(looksSecret("token: required")).toBe(false);
    expect(looksSecret("AWS_SECRET_ACCESS_KEY=<your key>")).toBe(false);
    expect(looksSecret("use AKIAABCDEFGHIJKLMNOP")).toBe(true);
    expect(looksSecret("API_TOKEN=abc123def456ghi")).toBe(true);
    expect(looksSecret("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(() => validateRequest(hcp({ provide: "Here: AKIAABCDEFGHIJKLMNOP" }))).toThrow(/secret/);
  });

  it("keeps drop paths inside the secrets directory and expands variables", () => {
    expect(resolveDropPath("/s/hcp-aws.env", "/s")).toBe("/s/hcp-aws.env");
    expect(resolveDropPath("nested/k.env", "/s")).toBe("/s/nested/k.env");
    expect(() => resolveDropPath("/s/../etc/passwd", "/s")).toThrow(/outside the secrets directory/);
    expect(() => resolveDropPath("/s", "/s")).toThrow(RequestError);
    expect(() => resolveDropPath("/srv/other/k", "/s")).toThrow(RequestError);
    expect(isInside("/s", "/s2/x")).toBe(false);
    expect(expandVars("${A}/x/$B", { A: "/a", B: "b" })).toBe("/a/x/b");
    expect(() => expandVars("$MISSING/x", {})).toThrow(/MISSING is not set/);
  });

  it("never redacts the secrets directory itself: it is where secrets go, and requests must show it", () => {
    expect(withoutSecretsLocation(["/srv/research/secrets", "/srv/research/secrets/", "/srv/research/secrets/hcp-aws.env", "sk-live-abcdefgh", "/srv/research/secrets2", "/srv/other"], "/srv/research/secrets")).toEqual([
      "sk-live-abcdefgh",
      "/srv/research/secrets2",
      "/srv/other",
    ]);
  });

  it("renders local and ssh commands that never take the secret as an argument", () => {
    expect(requestCommands("r1", { cli: "octoswarm", repo: "/srv/p", dropPath: "/s/k.env" })).toEqual(["octoswarm request fulfill r1 --from-file <file> --repo /srv/p"]);
    expect(requestCommands("r2", { cli: "sudo -n -u octo octoswarm", ssh: "ssh me@host", repo: "/srv/p", dropPath: "/s/k.env" })[1]).toBe("ssh me@host 'sudo -n -u octo octoswarm request fulfill r2 --stdin --repo /srv/p' < <file>");
    expect(requestCommands("r3", { cli: "octoswarm", repo: "/srv/my p" })).toEqual([`octoswarm request fulfill r3 --note "<what you did>" --repo '/srv/my p'`]);
  });
});

describe("resource requests: filing and the fold", () => {
  it("files a request with the caller's task, posts an Inbox notice, and refiling updates the open one", () => {
    const { runDir, service, state, secretsDir } = run();
    const first = service.file("hcp-a1", hcp());
    expect(first).toMatchObject({ requestId: "r1", status: "filed" });
    expect(state.resourceRequests[0]).toMatchObject({ id: "r1", taskId: "hcp", unblocks: ["hcp"], dropPath: join(secretsDir, "hcp-aws.env"), satisfiedWhen: [{ fileExists: join(secretsDir, "hcp-aws.env") }], status: "open" });
    expect(state.humanMessages).toHaveLength(1);
    expect(state.humanMessages[0]).toMatchObject({ kind: "request", requestId: "r1", importance: "normal" });
    expect(state.humanMessages[0]!.body).toContain("request fulfill r1 --from-file <file>");

    // Same drop path from another agent, with another task and higher urgency: the same request.
    const again = service.file("planner-2", hcp({ title: "HCP keys please", unblocks: ["aomic"], urgency: "high" }));
    expect(again).toMatchObject({ requestId: "r1", status: "updated" });
    expect(state.resourceRequests).toHaveLength(1);
    expect(state.resourceRequests[0]).toMatchObject({ title: "HCP keys please", urgency: "high", unblocks: ["hcp", "aomic"], refiles: 1, filers: ["hcp-a1", "planner-2"], agentId: "hcp-a1" });
    expect(state.humanMessages).toHaveLength(1);
    // Same type and title, no drop path: also the same.
    service.file("hcp-a1", { type: "human_action", title: "Accept the HCP terms", why: "w", provide: "p", action: "Click accept", workaround: "w", triedAlready: "t" });
    expect(service.file("hcp-a1", { type: "human_action", title: "accept the HCP terms!", why: "w2", provide: "p", action: "Click accept", workaround: "w", triedAlready: "t" }).status).toBe("updated");
    expect(state.resourceRequests.map((request) => request.id)).toEqual(["r1", "r2"]);
    expect(foldEvents(readEvents(join(runDir, "events.jsonl"))).resourceRequests).toEqual(state.resourceRequests);
  });

  it("refuses drop paths outside the secrets directory and unknown tasks, and reports what is already met", () => {
    const { service, secretsDir } = run({ env: { HCP_KEY_ID: "x" } });
    expect(() => service.file("hcp-a1", hcp({ dropPath: "/etc/hcp-aws.env" }))).toThrow(/outside the secrets directory/);
    expect(() => service.file("hcp-a1", hcp({ unblocks: ["nope"] }))).toThrow(/no task in this run: nope/);
    expect(() => service.file("hcp-a1", hcp({ satisfiedWhen: [{ fileExists: "relative/path" }] }))).toThrow(/absolute/);
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(join(secretsDir, "hcp-aws.env"), "x");
    expect(service.file("hcp-a1", hcp()).status).toBe("already_satisfied");
    expect(service.file("hcp-a1", hcp({ dropPath: "other.env", satisfiedWhen: [{ envVar: "HCP_KEY_ID" }] })).status).toBe("already_satisfied");
  });

  it("keeps requests whole in the dashboard's first-screen snapshot and lists them for the planner", () => {
    const { service, state } = run();
    service.file("hcp-a1", hcp({ urgency: "blocking" }));
    expect(liteSnapshotOf(snapshotOf(state, { events: 10 })).state.resourceRequests).toEqual(state.resourceRequests);
    expect(requestsNote(state, Date.now())).toMatch(/^- r1 OPEN \(blocking, credential, waiting 0 min\): HCP Open Access S3 credentials\. Unblocks hcp\. Done when: file exists: .*hcp-aws\.env\. Workaround: AOMIC/);
  });
});

describe("resource requests: checks", () => {
  it("checks files (with a * pattern), variables and commands", async () => {
    const dir = tempDir("checks-");
    mkdirSync(join(dir, "hcp"));
    expect(fileCheck(join(dir, "hcp", "*.csv")).passed).toBe(false);
    writeFileSync(join(dir, "hcp", "empty.csv"), "");
    expect(fileCheck(join(dir, "hcp", "*.csv")).passed).toBe(false);
    writeFileSync(join(dir, "hcp", "behavior.csv"), "Subject,PMAT24_A_CR\n");
    expect(fileCheck(join(dir, "hcp", "*.csv"))).toEqual({ passed: true, detail: `${join(dir, "hcp", "behavior.csv")} exists` });
    const options = { env: { KEY: "set" }, cwd: dir, commandChecks: true };
    expect((await runCheck({ envVar: "KEY" }, options)).passed).toBe(true);
    expect((await runCheck({ envVar: "OTHER" }, options)).passed).toBe(false);
    expect((await runCheck({ command: "test -d hcp" }, options)).passed).toBe(true);
    expect(await runCheck({ command: "exit 3" }, options)).toEqual({ passed: false, detail: "command exited 3" });
    expect((await runCheck({ command: "sleep 5" }, { ...options, timeoutMs: 100 })).detail).toMatch(/timed out/);
    expect((await runCheck({ command: "true" }, { ...options, commandChecks: false })).detail).toMatch(/requests.commandChecks/);
  });

  it("settles a request when a check passes: requeues its blocked tasks and tells the planner", async () => {
    const { service, state, secretsDir, triggers, block, advance } = run();
    block();
    service.file("hcp-a1", hcp({ satisfiedWhen: [{ fileExists: "$SECRETS/hcp-aws.env" }, { command: "test -f behavior.csv" }] }));
    await service.tick();
    expect(state.resourceRequests[0]!.status).toBe("open");
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(join(secretsDir, "hcp-aws.env"), "AWS_ACCESS_KEY_ID=x\n");
    await service.tick();
    expect(state.resourceRequests[0]!.status).toBe("open");
    advance(5 * 60_000);
    await service.tick();
    expect(state.resourceRequests[0]).toMatchObject({ status: "satisfied", via: "check", requeued: ["hcp"], detail: `${join(secretsDir, "hcp-aws.env")} exists` });
    expect(state.tasks.hcp).toMatchObject({ status: "queued", attempt: 0 });
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toContain("Resource request r1 (\"HCP Open Access S3 credentials\") is satisfied");
    expect(triggers[0]).toContain("Requeued blocked task(s): hcp.");
    expect(triggers[0]).toContain("nobody prints, logs or commits its contents");
  });

  it("matches a command check when no file appears", async () => {
    const { repo, service, state, advance } = run();
    service.file("hcp-a1", hcp({ satisfiedWhen: [{ command: "test -f ready.flag" }] }));
    writeFileSync(join(repo, "ready.flag"), "1");
    advance(1);
    await service.tick();
    expect(state.resourceRequests[0]).toMatchObject({ status: "satisfied", detail: "command exited 0: test -f ready.flag" });
  });
});

describe("resource requests: the human's actions", () => {
  it("records fulfils and declines from the run's inbox once, and answers never read them", async () => {
    const { runDir, service, state, triggers, block } = run();
    block();
    service.file("hcp-a1", hcp());
    service.file("hcp-a1", { type: "budget", title: "Raise the cap to $5000", why: "w", provide: "A higher cap", action: "Raise budget.maxCostUsd", workaround: "Fewer models", triedAlready: "t" });
    expect(() => submitRequestAction(runDir, { requestId: "r2", action: "decline" }, "cli")).toThrow(/note/);
    expect(() => submitRequestAction(runDir, { requestId: "r9", action: "decline", note: "no" }, "cli")).toThrow(/No request r9/);
    expect(() => submitRequestAction(runDir, { requestId: "r2", action: "decline", note: "my key is API_TOKEN=abc123def456ghi" }, "ui")).toThrow(/secret/);
    submitRequestAction(runDir, { requestId: "r1", action: "fulfill", installed: "installed 40 bytes at /x (mode 600)" }, "cli");
    submitRequestAction(runDir, { requestId: "r2", action: "decline", note: "Not this month." }, "ui");
    expect(() => submitRequestAction(runDir, { requestId: "r2", action: "decline", note: "again" }, "ui")).toThrow(/already has a decline waiting/);
    expect([...pendingRequestActions(runDir).keys()]).toEqual(["r1", "r2"]);
    expect(readInbox(runDir)).toEqual([]);

    await service.tick();
    expect(readdirSync(inboxDir(runDir))).toEqual([]);
    expect(state.resourceRequests.map((request) => [request.id, request.status, request.via])).toEqual([
      ["r1", "fulfilled", "cli"],
      ["r2", "declined", "ui"],
    ]);
    expect(state.resourceRequests[0]!.detail).toBe("installed 40 bytes at /x (mode 600)");
    expect(state.tasks.hcp!.status).toBe("queued");
    expect(triggers[1]).toBe('The human declined resource request r2 ("Raise the cap to $5000"). The human\'s note: Not this month. Go on with the workaround (Fewer models), re-plan the tasks that waited on it (hcp), and do not file it again.');
    expect(() => submitRequestAction(runDir, { requestId: "r2", action: "fulfill", note: "ok" }, "cli")).toThrow(/already declined/);
    // A declined request is not filed again.
    expect(service.file("hcp-a1", { type: "budget", title: "Raise the cap to $5000", why: "w", provide: "p", action: "a", workaround: "w", triedAlready: "t" })).toMatchObject({ requestId: "r2", status: "declined" });
    expect(requestsNote(state, Date.now())).toContain("r2 declined by the human (Not this month.)");
  });

  it("lets the filer or the planner withdraw a request", () => {
    const { service, state } = run();
    service.file("hcp-a1", hcp());
    expect(() => service.withdraw("other-a1", "r1", "done")).toThrow(/only they or the planner/);
    expect(service.withdraw("planner-2", "r1", "Using BALSA instead").status).toBe("withdrawn");
    expect(state.resourceRequests[0]).toMatchObject({ status: "withdrawn", via: "agent", note: "Using BALSA instead" });
    expect(() => service.withdraw("hcp-a1", "r1", "x")).toThrow(/already withdrawn/);
  });

  it("installs a secret at the drop path with mode 600, atomically, never outside the secrets directory", () => {
    const { runDir, secretsDir } = run();
    const owner = { uid: process.getuid!(), gid: process.getgid!() };
    const result = installSecret(join(secretsDir, "hcp-aws.env"), Buffer.from("AWS_ACCESS_KEY_ID=x\n"), { secretsDir, owner });
    expect(result).toEqual({ path: join(secretsDir, "hcp-aws.env"), bytes: 20 });
    expect(statSync(result.path).mode & 0o777).toBe(0o600);
    expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(result.path, "utf8")).toBe("AWS_ACCESS_KEY_ID=x\n");
    expect(readdirSync(secretsDir)).toEqual(["hcp-aws.env"]);
    installSecret("hcp-aws.env", Buffer.from("new"), { secretsDir, owner });
    expect(readFileSync(result.path, "utf8")).toBe("new");
    expect(() => installSecret("/tmp/elsewhere.env", Buffer.from("x"), { secretsDir, owner })).toThrow(/outside the secrets directory/);
    expect(() => installSecret("empty.env", Buffer.alloc(0), { secretsDir, owner })).toThrow(/empty/);
    // A symlinked subdirectory that leads out of the secrets directory is refused.
    const outside = tempDir("outside-");
    symlinkSync(outside, join(secretsDir, "link"));
    expect(() => installSecret("link/k.env", Buffer.from("x"), { secretsDir, owner })).toThrow(/outside/);
    symlinkSync(join(outside, "target"), join(secretsDir, "dangling.env"));
    expect(() => installSecret("dangling.env", Buffer.from("x"), { secretsDir, owner })).toThrow(/not a regular file/);
    expect(existsSync(join(outside, "target"))).toBe(false);
    expect(lstatSync(join(secretsDir, "dangling.env")).isSymbolicLink()).toBe(true);
    expect(() => installSecret("other.env", Buffer.from("x"), { secretsDir, owner: { uid: owner.uid + 1, gid: owner.gid } })).toThrow(/run's user/);
    expect(readRequestActions(runDir)).toEqual([]);
  });

  it("formats the list: open first with the command, then settled", () => {
    const { service, state } = run();
    service.file("hcp-a1", hcp({ urgency: "high" }));
    service.file("hcp-a1", { type: "compute", title: "A GPU node", why: "w", provide: "p", action: "Start the node", workaround: "CPU", triedAlready: "t" });
    service.withdraw("hcp-a1", "r2", "not needed");
    const text = formatRequests(state.resourceRequests, { runId: "r1", pending: new Map([["r1", "fulfilled"]]) });
    expect(text).toContain("2 resource requests in run r1, 1 open:");
    expect(text).toContain("r1  [fulfilled (recorded when the orchestrator next checks)]  credential, high  HCP Open Access S3 credentials");
    expect(text).toContain("$ octoswarm request fulfill r1 --from-file <file> --repo");
    expect(text).toContain("r2  [withdrawn]  compute, normal  A GPU node");
    expect(formatRequests(state.resourceRequests, { runId: "r1", openOnly: true })).not.toContain("A GPU node");
  });
});

describe("resource requests: run health", () => {
  it("warns about a blocking request open longer than requestOpenHours, never critical", () => {
    const { service, state } = run();
    service.file("hcp-a1", hcp({ urgency: "blocking" }));
    service.file("hcp-a1", { type: "compute", title: "GPU", why: "w", provide: "p", action: "a", workaround: "w", triedAlready: "t" });
    const health = { ...DEFAULT_CONFIG.health, requestOpenHours: 2 };
    const at = (hours: number) => Date.parse(state.resourceRequests[0]!.ts) + hours * 3_600_000;
    expect(evaluateHealth(state, health, at(1)).filter((finding) => finding.detector === "request_open")).toEqual([]);
    const findings = evaluateHealth(state, health, at(5)).filter((finding) => finding.detector === "request_open");
    expect(findings).toEqual([expect.objectContaining({ id: "request_open:r1", severity: "warn", subject: "r1" })]);
    expect(findings[0]!.reason).toContain("blocking resource request r1");
    expect(evaluateHealth(state, { ...health, requestOpenHours: 0 }, at(5)).filter((finding) => finding.detector === "request_open")).toEqual([]);
  });
});

describe("request_resource over MCP", () => {
  let coordination: CoordinationService | undefined;
  afterEach(async () => {
    await coordination?.close();
    coordination = undefined;
  });

  it("files and withdraws through the coordination tools, refusing secrets", async () => {
    const { runDir, log, service } = run();
    coordination = await startCoordinationService({ log, credentialDir: join(runDir, "credentials") });
    coordination.requests = service.api();
    const launch = coordination.registerAgent("hcp-a1");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { authorization: `Bearer ${launch.token}` } } }));
    try {
      const tools = await client.listTools();
      expect(tools.tools.find((tool) => tool.name === "request_resource")?.inputSchema.required?.sort()).toEqual(["provide", "title", "triedAlready", "type", "why", "workaround"]);
      const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as CallToolResult;
      const filed = await call("request_resource", { ...hcp(), satisfiedWhen: [{ fileExists: "$SECRETS/hcp-aws.env" }] });
      expect(filed.isError).toBeFalsy();
      expect(JSON.parse((filed.content[0] as { text: string }).text)).toMatchObject({ requestId: "r1", status: "filed" });
      const secret = await call("request_resource", { ...hcp(), provide: "AKIAABCDEFGHIJKLMNOP" });
      expect(secret.isError).toBe(true);
      expect((secret.content[0] as { text: string }).text).toMatch(/^denied: .*secret/);
      const withdrawn = await call("withdraw_request", { id: "r1", reason: "BALSA exports arrived" });
      expect(JSON.parse((withdrawn.content[0] as { text: string }).text)).toMatchObject({ status: "withdrawn" });
    } finally {
      await client.close();
    }
  });
});

describe("redaction keeps the secrets directory readable", () => {
  it("a run whose env names the secrets directory in a SECRET variable logs drop paths in the clear", async () => {
    const repo = realpathSync(tempDir("requests-redact-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const secretsDir = join(repo, "secrets");
    const config = structuredClone(DEFAULT_CONFIG);
    config.requests = { ...config.requests, secretsDir };
    config.env.vars = { PROJECT_SECRETS: secretsDir };
    const orchestrator = await Orchestrator.create("Study things", { repo, config, env: { env: { PATH: process.env.PATH ?? "", API_TOKEN: "tok-abcdefgh-123" }, aliased: [] }, registry: new AdapterRegistry() });
    expect(orchestrator.log.secrets).toContain("tok-abcdefgh-123");
    expect(orchestrator.log.secrets).not.toContain(secretsDir);
    const event = orchestrator.log.append({ type: "agent_activity", agentId: "orchestrator", activity: `drop at ${secretsDir}/hcp-aws.env, token tok-abcdefgh-123` });
    expect(event).toMatchObject({ activity: `drop at ${secretsDir}/hcp-aws.env, token [REDACTED]` });
  });
});

describe("requests config", () => {
  const load = (raw: unknown) => {
    const dir = tempDir("requests-config-");
    writeFileSync(join(dir, "config.json"), JSON.stringify(raw));
    return loadConfig(dir, join(dir, "config.json")).config;
  };

  it("defaults to a secrets directory under .octoswarm and takes the ssh and cli forms", () => {
    expect(DEFAULT_CONFIG.requests).toEqual({ secretsDir: ".octoswarm/secrets", checkMinutes: 5, commandChecks: true, cli: "octoswarm" });
    expect(DEFAULT_CONFIG.health.requestOpenHours).toBe(24);
    expect(load({ requests: { secretsDir: "/srv/secrets", ssh: "ssh -i ~/.ssh/k me@host", cli: "sudo -n -u octo octoswarm" } }).requests).toMatchObject({ secretsDir: "/srv/secrets", ssh: "ssh -i ~/.ssh/k me@host", cli: "sudo -n -u octo octoswarm" });
    expect(() => load({ requests: { secretDir: "/x" } })).toThrow(/requests.secretDir is not a setting/);
    expect(() => load({ requests: { checkMinutes: 0 } })).toThrow(/checkMinutes/);
    expect(() => load({ requests: { cli: "it's" } })).toThrow(/single quotes/);
  });
});

describe("octoswarm requests / request (CLI)", () => {
  const cli = (repo: string, args: string[], input?: string) =>
    new Promise<{ stdout: string; stderr: string; code: number }>((done) => {
      const child = execFile(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), ...args, "--repo", repo], { env: { ...process.env, NO_COLOR: "1" } }, (error, stdout, stderr) =>
        done({ stdout, stderr, code: error ? ((error as { code?: number }).code ?? 1) : 0 }),
      );
      child.stdin?.end(input ?? "");
    });

  it("lists requests, installs a secret from a file and from stdin without printing it, and declines", async () => {
    const { repo, service, runDir } = run();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    mkdirSync(join(repo, ".octoswarm"), { recursive: true });
    writeFileSync(join(repo, ".octoswarm", "config.json"), JSON.stringify({ requests: { secretsDir: "secrets" } }));
    service.file("hcp-a1", hcp());
    service.file("hcp-a1", { type: "human_action", title: "Accept the data terms", why: "w", provide: "p", action: "Accept", workaround: "w", triedAlready: "t" });
    service.file("hcp-a1", { type: "budget", title: "More budget", why: "w", provide: "p", action: "Raise it", workaround: "w", triedAlready: "t" });

    const listed = await cli(repo, ["requests", "--open"]);
    expect(listed.stdout).toContain("3 resource requests in run r1, 3 open:");
    const json = JSON.parse((await cli(repo, ["requests", "--json"])).stdout) as { open: number; requests: { id: string }[] };
    expect(json.open).toBe(3);

    const source = join(tempDir("secret-src-"), "hcp-aws.env");
    writeFileSync(source, "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP\nAWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz0123456789ABCD\n");
    const fulfilled = await cli(repo, ["request", "fulfill", "r1", "--from-file", source]);
    expect(fulfilled.code).toBe(0);
    expect(fulfilled.stdout).toContain(`Installed ${statSync(source).size} bytes at ${join(repo, "secrets", "hcp-aws.env")} (mode 600)`);
    expect(fulfilled.stdout + fulfilled.stderr).not.toContain("AKIA");
    expect(statSync(join(repo, "secrets", "hcp-aws.env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(repo, "secrets", "hcp-aws.env"), "utf8")).toBe(readFileSync(source, "utf8"));
    expect(readFileSync(join(runDir, "events.jsonl"), "utf8")).not.toContain("AKIA");
    expect(JSON.stringify(readRequestActions(runDir))).not.toContain("AKIA");

    const again = await cli(repo, ["request", "fulfill", "r1", "--stdin"], "x");
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("already has a fulfill waiting");
    const noDrop = await cli(repo, ["request", "fulfill", "r2", "--stdin"], "x");
    expect(noDrop.stderr).toContain("has no drop path");
    expect((await cli(repo, ["request", "fulfill", "r2", "--note", "Accepted the terms"])).code).toBe(0);
    expect((await cli(repo, ["request", "decline", "r3"])).stderr).toContain("note");
    expect((await cli(repo, ["request", "decline", "r3", "--note", "Not now"])).stdout).toContain("r3 declined; recorded in the log when the run resumes.");
    expect((await cli(repo, ["requests"])).stdout).toContain("r3  [declined (recorded when the orchestrator next checks)]");
    expect([...pendingRequestActions(runDir).keys()].sort()).toEqual(["r1", "r2", "r3"]);

    const status = JSON.parse((await cli(repo, ["status", "--json"])).stdout) as { requests: { total: number; open: { id: string; commands: string[] }[] } };
    expect(status.requests.total).toBe(3);
    expect(status.requests.open.map((item) => item.id)).toEqual(["r1", "r2", "r3"]);
  }, 60_000);

  it("installs from stdin", async () => {
    const { repo, service } = run();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    mkdirSync(join(repo, ".octoswarm"), { recursive: true });
    writeFileSync(join(repo, ".octoswarm", "config.json"), JSON.stringify({ requests: { secretsDir: "secrets" } }));
    service.file("hcp-a1", hcp());
    const piped = await cli(repo, ["request", "fulfill", "r1", "--stdin"], "AWS_ACCESS_KEY_ID=x\n");
    expect(piped.code).toBe(0);
    expect(readFileSync(join(repo, "secrets", "hcp-aws.env"), "utf8")).toBe("AWS_ACCESS_KEY_ID=x\n");
    expect(piped.stdout).not.toContain("AWS_ACCESS_KEY_ID");
  }, 60_000);
});
