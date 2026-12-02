import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, readlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter, AgentRunRequest } from "../src/agents/adapter.js";
import { ClaudeCodeAdapter } from "../src/agents/claude-code.js";
import { CodexAdapter } from "../src/agents/codex.js";
import { CursorAdapter } from "../src/agents/cursor.js";
import { GeminiCliAdapter, geminiCliPolicy } from "../src/agents/gemini-cli.js";
import { OpenCodeAdapter, opencodeEnvironment } from "../src/agents/opencode.js";
import { assertCoordinationCapability, prepareCoordinationCommand, recoverCursorCoordination, recoverCoordinationConfigs, type CoordinationBackend } from "../src/agents/coordination-config.js";
import { COORDINATION_TOOLS, MESSAGING_TOOLS, startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { git } from "../src/git/git.js";
import { startCoordinationHooks, type CoordinationHooks } from "../src/git/coordination-hooks.js";

const directories: string[] = [];
const services: CoordinationService[] = [];
const hooksToClose: CoordinationHooks[] = [];
afterEach(async () => {
  for (const hooks of hooksToClose.splice(0)) await hooks.close();
  for (const service of services.splice(0)) await service.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "coord-adapter-"));
  directories.push(directory);
  const cwd = join(directory, "checkout with spaces");
  const home = join(directory, "home");
  await mkdir(cwd); await mkdir(home);
  const path = join(directory, "events.jsonl");
  const service = await startCoordinationService({ log: new EventLog(path), credentialDir: join(directory, "credentials") });
  services.push(service);
  const launch = service.registerAgent("parent");
  const request: AgentRunRequest = {
    agentId: "parent", prompt: "do work", cwd, model: "test", extraArgs: [], readOnly: false,
    allowSubagents: true, writableDirs: [], env: { ...process.env, HOME: home }, timeoutMs: 20_000,
    rawLogPath: join(directory, "raw.jsonl"), signal: new AbortController().signal,
    coordination: { ...launch, configDir: join(directory, "private") },
  };
  return { directory, request, service, path };
}

// An offline CLI fixture deliberately reads the backend's real config schema and starts the
// configured MCP command from an unrelated cwd. It never receives the bearer token directly.
async function executable(directory: string, backend: CoordinationBackend, help = "--mcp-config --config --json --approve-mcps --mode stream-json --approval-mode --policy plan --format --agent --auto") {
  const path = join(directory, `${backend}.mjs`);
  const source = `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"))};
import { StdioClientTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js"))};
const args = process.argv.slice(2);
if(args.includes('--help')) { console.log(${JSON.stringify(help)}); process.exit(0); }
if(args.includes('mcp')) { console.log('[]'); process.exit(0); }
const backend = ${JSON.stringify(backend)};
let config, server, policy;
if (backend === 'claude-code') config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config')+1], 'utf8'));
if (backend === 'cursor') { config = JSON.parse(readFileSync('.cursor/mcp.json', 'utf8')); try { policy = JSON.parse(readFileSync('.cursor/cli.json','utf8')); } catch {} }
if (backend === 'gemini-cli') { config = JSON.parse(readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8')); if(args.includes('--policy')) policy=readFileSync(args[args.indexOf('--policy')+1],'utf8'); }
if (backend === 'opencode') {
 config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
 const entry = config.mcp['octoswarm-coordination'];
 if(entry.type !== 'local' || !entry.enabled || !Array.isArray(entry.command)) throw Error('invalid OpenCode MCP schema');
 server = {command:entry.command[0],args:entry.command.slice(1),env:entry.environment};
}
if (backend === 'codex') {
 server = {};
 for(let i=0;i<args.length;i++) if(args[i] === '-c') {
  const pair = args[++i];
  if(!pair.startsWith('mcp_servers.octoswarm-coordination.')) continue;
  const equal=pair.indexOf('='); const key=pair.slice(0,equal).split('.').at(-1); const value=pair.slice(equal+1);
  server[key] = key === 'env' ? Object.fromEntries([...value.matchAll(/("(?:[^"\\\\]|\\\\.)*") = ("(?:[^"\\\\]|\\\\.)*")/g)].map(m=>[JSON.parse(m[1]),JSON.parse(m[2])])) : JSON.parse(value);
 }}
server ??= config.mcpServers['octoswarm-coordination'];
if(typeof server.command !== 'string' || !Array.isArray(server.args) || !server.env.OCTOSWARM_COORDINATION_TOKEN_FILE) throw Error('invalid stdio schema');
const client=new Client({name:'offline-cli',version:'1'});
await client.connect(new StdioClientTransport({command:server.command,args:server.args,env:{...process.env,...server.env},cwd:process.cwd(),stderr:'pipe'}));
const listed=(await client.listTools()).tools.map(t=>t.name).sort();
async function call(name,arguments_={}) {
 const result=await client.callTool({name,arguments:arguments_}); if(result.isError) throw Error(JSON.stringify(result));
 return JSON.parse(result.content[0].text);
}
await call('send',{to:'orchestrator',subject:'optional message',body:'from native child identity'});
await call('inbox');
const claim=await call('claim',{target:'src/shared file.ts',ttlSeconds:10,exclusive:true});
await call('renew',{claimId:claim.leaseId});
const who=await call('who_has',{pathOrTask:'src/shared file.ts'});
await call('release',{claimId:claim.leaseId});
await client.close();
writeFileSync(${JSON.stringify(join(directory, "capture.json"))},JSON.stringify({args,config,policy,server,listed,owner:who.claims[0].agentId,home:process.env.HOME,codexHome:process.env.CODEX_HOME,systemDefaults:process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH}));
const final = backend === 'codex' ? {type:'turn.completed'} : backend === 'gemini-cli' ? {type:'result',status:'success'} : backend === 'opencode' ? {type:'step_finish',sessionID:'s',part:{id:'p',messageID:'m',reason:'stop'}} : {type:'result',subtype:'success',result:'done'};
console.log(JSON.stringify(final));
`;
  await writeFile(path, source, { mode: 0o700 });
  return path;
}

const constructors: Record<CoordinationBackend, new (settings: {command: string}) => AgentAdapter> = {
  "claude-code": ClaudeCodeAdapter, codex: CodexAdapter, cursor: CursorAdapter,
  "gemini-cli": GeminiCliAdapter, opencode: OpenCodeAdapter,
};

describe("private coordination adapter configurations", () => {
  for (const backend of Object.keys(constructors) as CoordinationBackend[]) {
    it.each([false,true])(`${backend} launches (readOnly=%s) with its documented schema and can call all six tools`, async (readOnly) => {
      const { directory, request, path } = await setup();
      request.readOnly = readOnly;
      const globals: Record<string,string> = {
        ".claude.json": '{"oauthAccount":{"email":"local@example.test"},"custom":true}\n',
        ".codex/config.toml": 'model = "keep-me"\n',
        ".codex/auth.json": '{"token":"test-preserved"}\n',
        ".cursor/cli-config.json": '{"version":1,"permissions":{"allow":[],"deny":[]}}\n',
        ".cursor/mcp.json": '{"mcpServers":{"global":{"command":"keep-me"}}}\n',
        ".gemini/settings.json": '{"security":{"auth":{"selectedType":"oauth-personal"}}}\n',
        ".config/opencode/opencode.json": '{"provider":{"existing":{}}}\n',
      };
      const digest = (value: string) => createHash("sha256").update(value).digest("hex");
      for (const [relative, content] of Object.entries(globals)) {
        const path = join(request.env.HOME!,relative); await mkdir(dirname(path),{recursive:true}); await writeFile(path,content);
      }
      const projectPath = join(request.cwd, ".cursor", "mcp.json");
      await mkdir(join(request.cwd, ".cursor"));
      const original = '{ "mcpServers": {"existing": {"command":"keep-me"}}, "custom": true }\n';
      await writeFile(projectPath, original, {mode:0o640});
      const cliPath = join(request.cwd,".cursor","cli.json");
      const cliOriginal = '{"permissions":{"allow":["Shell(*)","Write(**)"],"deny":["Read(secret)"]}}\n';
      await writeFile(cliPath,cliOriginal);
      const systemPath = join(directory, "system.json");
      await writeFile(systemPath, '{"model":{"name":"existing"},"mcpServers":{"existing":{"command":"keep-me"}}}');
      request.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = systemPath;
      request.env.OPENCODE_CONFIG_CONTENT = '{"provider":{"custom":{}},"mcp":{"existing":{"type":"local","command":["keep-me"]}}}';
      const command = await executable(directory, backend);
      const result = await new constructors[backend]({command}).run(request, () => {});
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      const capture = JSON.parse(await readFile(join(directory, "capture.json"), "utf8"));
      expect(capture.listed).toEqual([...MESSAGING_TOOLS].sort());
      expect(capture.owner).toBe("parent");
      // Isolated Cursor agents get a private HOME of links to the real one, without global MCP servers.
      expect(capture.home).toBe(backend === "cursor" ? join(request.coordination!.configDir, "cursor-home") : request.env.HOME);
      expect(capture.codexHome).toBe(request.env.CODEX_HOME);
      expect(JSON.stringify(capture)).not.toContain(request.coordination!.token);
      for (const [relative,content] of Object.entries(globals)) expect(digest(await readFile(join(request.env.HOME!,relative),"utf8"))).toBe(digest(content));
      expect(await readFile(projectPath, "utf8")).toBe(original);
      expect(await readFile(cliPath,"utf8")).toBe(cliOriginal);
      if(readOnly && backend === "cursor") {
        expect(capture.args).not.toContain("--mode"); expect(capture.args).not.toContain("--force");
        expect(capture.policy.permissions.deny).toEqual(["Read(secret)","Write(**)","Shell(*)"]);
        expect(capture.policy.permissions.allow).toEqual(["Read(**)",...COORDINATION_TOOLS.map(tool=>`Mcp(octoswarm-coordination:${tool})`)]);
      }
      if(readOnly && backend === "gemini-cli") expect(capture.policy).toBe(geminiCliPolicy(request));
      if(readOnly && backend === "opencode") expect(capture.config.agent["octoswarm-planner"].permission).toMatchObject({"*":"deny",edit:"deny",bash:"deny"});
      if(readOnly && backend === "codex") expect(capture.args).toContain("read-only");
      if (backend === "codex") {
        // codex exec runs with approval policy "never"; unapproved MCP calls fail instead of asking.
        expect(capture.server.default_tools_approval_mode).toBe("approve");
        expect(capture.args.filter((arg: string) => arg.includes("default_tools_approval_mode"))).toEqual(["mcp_servers.octoswarm-coordination.default_tools_approval_mode=\"approve\""]);
      }
      if(readOnly && backend === "claude-code") expect(capture.args).toContain("Write,Edit,MultiEdit,NotebookEdit");
      expect((await stat(projectPath)).mode & 0o777).toBe(0o640);
      if (backend === "cursor") expect(capture.config.mcpServers.existing.command).toBe("keep-me");
      if (backend === "gemini-cli") {
        expect(capture.config.model.name).toBe("existing");
        expect(capture.systemDefaults).toBe(join(directory, "system-defaults.json"));
        expect(await readFile(systemPath,"utf8")).not.toContain("octoswarm");
      }
      if (backend === "opencode") expect(capture.config).toMatchObject({provider:{custom:{}},mcp:{existing:{command:["keep-me"]}}});
      expect((await stat(request.coordination!.configDir)).mode & 0o777).toBe(0o700);
      for (const file of await readdir(request.coordination!.configDir)) expect((await stat(join(request.coordination!.configDir,file))).mode & 0o777).toBe(0o600);
      const events = readEvents(path);
      expect(events.map(e=>e.type)).toContain("message_sent");
      expect(events.filter(e=>e.type === "lease_claimed")).toHaveLength(1);
      expect(await readFile(request.rawLogPath,"utf8")).not.toContain(request.coordination!.token);
    }, 20_000);
  }

  it("lets sandboxed Cursor workers call the coordination tools while keeping the project's rules", async () => {
    const { directory, request } = await setup();
    await mkdir(join(request.cwd, ".cursor"));
    const cliPath = join(request.cwd, ".cursor", "cli.json");
    const cliOriginal = '{"permissions":{"allow":["Shell(npm)"],"deny":["Read(.env*)"]}}\n';
    await writeFile(cliPath, cliOriginal);
    request.writableDirs = [join(directory, "git-common")];
    const command = await executable(directory, "cursor");
    const result = await new CursorAdapter({ command, sandbox: "enabled" }).run(request, () => {});
    expect(result.error).toBeUndefined();
    const capture = JSON.parse(await readFile(join(directory, "capture.json"), "utf8"));
    expect(capture.listed).toEqual([...MESSAGING_TOOLS].sort());
    expect(capture.args).not.toContain("--force");
    expect(capture.args.join(" ")).toContain(`--sandbox enabled --add-dir ${request.writableDirs[0]}`);
    expect(capture.args[0]).toBe("--approve-mcps");
    expect(capture.policy.permissions).toEqual({
      allow: ["Shell(npm)", ...COORDINATION_TOOLS.map((tool) => `Mcp(octoswarm-coordination:${tool})`)],
      deny: ["Read(.env*)"],
    });
    expect(await readFile(cliPath, "utf8")).toBe(cliOriginal);
  }, 20_000);

  it("adds no project permissions for forced Cursor workers", async () => {
    const { directory, request } = await setup();
    const command = await executable(directory, "cursor");
    const result = await new CursorAdapter({ command }).run(request, () => {});
    expect(result.error).toBeUndefined();
    const capture = JSON.parse(await readFile(join(directory, "capture.json"), "utf8"));
    expect(capture.args).toContain("--force");
    expect(capture.policy).toBeUndefined();
  }, 20_000);

  it("permits exactly coordination tools in planner policies without granting writes", async () => {
    const { request } = await setup(); request.readOnly = true;
    const policy = geminiCliPolicy(request)!;
    expect(policy).toContain('toolName = "*"\ndecision = "deny"');
    expect(policy).toContain('mcpName = "octoswarm-coordination"');
    expect(policy).toContain(JSON.stringify(COORDINATION_TOOLS));
    const open = JSON.parse(opencodeEnvironment(request).OPENCODE_CONFIG_CONTENT!);
    const permissions = open.agent["octoswarm-planner"].permission;
    expect(permissions).toMatchObject({"*":"deny",edit:"deny",bash:"deny",task:"deny"});
    for (const tool of COORDINATION_TOOLS) expect(permissions[`octoswarm-coordination_${tool}`]).toBe("allow");
  });

  it.each(["claude-code", "codex", "cursor", "gemini-cli", "opencode"] as const)("%s reports observed missing capabilities before changing files", async (backend) => {
    const { directory, request } = await setup();
    const command = await executable(directory, backend, "Usage: unsupported old cli --help");
    await expect(new constructors[backend]({command}).run(request,()=>{})).rejects.toThrow(/--help does not advertise.*Upgrade the CLI/);
    await expect(stat(request.coordination!.configDir)).rejects.toMatchObject({code:"ENOENT"});
  });

  it("retries a --help probe that timed out, then reuses the result without running the CLI again", async () => {
    const { directory, request } = await setup();
    const counter = join(directory, "probes");
    const command = join(directory, "slow-claude.mjs");
    await writeFile(command, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(counter)}, 'x');
const n = readFileSync(${JSON.stringify(counter)}, 'utf8').length;
setTimeout(() => console.log('--mcp-config'), n === 1 ? 3000 : 0);
`, { mode: 0o755 });
    await assertCoordinationCapability("claude-code", command, request, [500, 10_000]);
    expect(await readFile(counter, "utf8")).toBe("xx");
    await Promise.all([1, 2, 3].map(() => assertCoordinationCapability("claude-code", command, request, [500, 10_000])));
    expect(await readFile(counter, "utf8")).toBe("xx");
  }, 20_000);

  it("fails a --help probe of a missing executable without retrying", async () => {
    const { directory, request } = await setup();
    const started = Date.now();
    await expect(assertCoordinationCapability("claude-code", join(directory, "no-such-cli"), request, [500, 60_000])).rejects.toThrow(/could not be verified.*Install a supported CLI/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("preserves same-basename user Cursor symlinks and recovers interrupted overlays", async () => {
    const { directory, request } = await setup();
    await mkdir(join(request.cwd,".cursor"));
    const original = join(directory,"cursor-mcp.json");
    await writeFile(original,'{"custom":"preserved"}\n');
    const path=join(request.cwd,".cursor","mcp.json");
    await symlink(original,path);
    const command=await executable(directory,"cursor");
    const prepared=await prepareCoordinationCommand("cursor",{command,args:[]},request);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    await prepared.cleanup();
    expect(await readlink(path)).toBe(original);
    const pending=await prepareCoordinationCommand("cursor",{command,args:[]},request);
    const recoveryPath=join(request.coordination!.configDir,"cursor-project-recovery.json");
    const metadata=JSON.parse(await readFile(recoveryPath,"utf8"));
    metadata.pid=2147483647;
    await writeFile(recoveryPath,JSON.stringify(metadata));
    await recoverCursorCoordination(request.cwd);
    expect(await readlink(path)).toBe(original);
    expect(await readFile(original,"utf8")).toBe('{"custom":"preserved"}\n');
    void pending;
  });
  it.each(["partial-install", "partial-restore"])("recovers Cursor %s from its durable marker", async (phase) => {
    const {directory,request} = await setup(); request.readOnly=true;
    await mkdir(join(request.cwd,".cursor"));
    const mcpPath=join(request.cwd,".cursor","mcp.json");
    const cliPath=join(request.cwd,".cursor","cli.json");
    const mcpOriginal='{"existing":"mcp"}\n'; const cliOriginal='{"permissions":{"allow":[],"deny":[]}}\n';
    await writeFile(mcpPath,mcpOriginal); await writeFile(cliPath,cliOriginal);
    const command=await executable(directory,"cursor");
    await prepareCoordinationCommand("cursor",{command,args:[]},request);
    const marker=join(request.coordination!.configDir,"cursor-project-recovery.json");
    const metadata=JSON.parse(await readFile(marker,"utf8")); metadata.pid=2147483647;
    await writeFile(marker,JSON.stringify(metadata));
    // Crash after replacing cli with its original, or after unlinking both originals before
    // installing either generated link. In both cases the marker is the source of truth.
    await rm(cliPath); await writeFile(cliPath,cliOriginal);
    if(phase === "partial-install") await rm(mcpPath);
    await recoverCoordinationConfigs(directory);
    await recoverCoordinationConfigs(directory); // Recovery is idempotent.
    expect(await readFile(mcpPath,"utf8")).toBe(mcpOriginal);
    expect(await readFile(cliPath,"utf8")).toBe(cliOriginal);
    await expect(stat(marker)).rejects.toMatchObject({code:"ENOENT"});
  });

  it.each([false,true])("removes staged Cursor artifacts after rejected commit (crash recovery=%s), preserving previous staged edits", async (crash) => {
    const {directory,request,service} = await setup(); request.readOnly=true;
    await git(request.cwd,["init","-q"]);
    await git(request.cwd,["config","user.name","Adapter test"]);
    await git(request.cwd,["config","user.email","adapter@example.test"]);
    await mkdir(join(request.cwd,".cursor"));
    const mcpPath=join(request.cwd,".cursor","mcp.json");
    await writeFile(mcpPath,'{"base":true}\n');
    await git(request.cwd,["add",".cursor/mcp.json"]); await git(request.cwd,["commit","-qm","initial"]);
    const staged='{"staged":"preserve this"}\n'; const working='{"working":"preserve this too"}\n';
    await writeFile(mcpPath,staged); await git(request.cwd,["add",".cursor/mcp.json"]); await writeFile(mcpPath,working);
    const originalIndex=await git(request.cwd,["ls-files","--stage","-z"]);
    const hooks=await startCoordinationHooks(service,join(directory,"hooks")); hooksToClose.push(hooks);
    const installed=await hooks.install(request.cwd,request.coordination!,undefined,[".cursor/mcp.json",".cursor/cli.json"]);
    const command=await executable(directory,"cursor");
    const prepared=await prepareCoordinationCommand("cursor",{command,args:[]},request);
    await git(request.cwd,["add","-f",".cursor/mcp.json",".cursor/cli.json"]);
    await expect(git(request.cwd,["commit","-qm","must reject generated config"])).rejects.toThrow(/generated|coordination|private/i);
    if(crash) {
      const marker=join(request.coordination!.configDir,"cursor-project-recovery.json");
      const metadata=JSON.parse(await readFile(marker,"utf8")); metadata.pid=2147483647; await writeFile(marker,JSON.stringify(metadata));
      await recoverCoordinationConfigs(directory);
    } else await prepared.cleanup();
    expect(await git(request.cwd,["ls-files","--stage","-z"])).toBe(originalIndex);
    expect(await readFile(mcpPath,"utf8")).toBe(working);
    await expect(lstat(join(request.cwd,".cursor","cli.json"))).rejects.toMatchObject({code:"ENOENT"});
    await installed.cleanup();
    await git(request.cwd,["commit","-qm","original staged edit is safe"]);
    expect(await git(request.cwd,["show","HEAD:.cursor/mcp.json"])).toBe(staged.trim());
    expect(await git(request.cwd,["ls-tree","HEAD",".cursor/mcp.json"])).toContain("100644");
  });

});
