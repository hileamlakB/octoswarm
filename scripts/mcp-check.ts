/**
 * Real check of MCP isolation: launches one agent per backend through Octoswarm's adapters, with a
 * live coordination server, and asks it to list the MCP tools it can call. Isolated agents should
 * list only the coordination tools. Costs one short request per backend and mode.
 *
 *   pnpm tsx scripts/mcp-check.ts [--repo .] [--modes isolated,inherit] [--write] [claude-code:<model>] [cursor:<model>] [codex:<model>]
 *
 * Agents run read-only, as planners do; `--write` runs them as workers.
 *
 * Prints tool names only; keys and server definitions are never read into the output.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AdapterRegistry } from "../src/agents/registry.js";
import { applyBinaryOverrides, loadConfig, parseRoleFlag } from "../src/config/config.js";
import { loadDotenv, resolveEnv } from "../src/config/env.js";
import { COORDINATION_TOOLS, startCoordinationService } from "../src/coordination/index.js";
import { EventLog } from "../src/events/log.js";
import type { McpMode } from "../src/agents/mcp-isolation.js";

const PROMPT = "Without calling any tool, list every MCP tool you can call right now (not built-in tools such as file, shell or search tools). " +
  "Reply with one line per tool formatted as server:tool and nothing else. If you have none, reply NONE.";
// Codex defers every MCP tool behind its tool search (`tool_search_always_defer_mcp_tools`), so the
// model cannot list them without searching. Ask it to search, then call one coordination tool:
// the raw log's `mcp_tool_call` items are the ground truth.
const CODEX_PROMPT = "Use your tool search to find every MCP tool available to you: search for octoswarm-coordination, supabase, robinhood, node_repl and computer-use. " +
  "Then call the octoswarm-coordination inbox tool once. Reply with one line per MCP tool you found, formatted as server:tool, and nothing else. If you found none, reply NONE.";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { repo: { type: "string" }, modes: { type: "string" }, write: { type: "boolean" } } });
const targets = (positionals.length > 0 ? positionals : ["claude-code:claude-haiku-4-5", "cursor:composer-2.5"]).map(parseRoleFlag);
const modes = (values.modes ?? "isolated").split(",") as McpMode[];
const repo = resolve(values.repo ?? ".");
const { config } = loadConfig(repo);
const env = resolveEnv(process.env, loadDotenv(join(repo, ".env")), config.env.aliases).env;
applyBinaryOverrides(config, {}, env);

const scratch = mkdtempSync(join(tmpdir(), "octoswarm-mcp-check-"));
const cwd = join(scratch, "project");
execFileSync("git", ["init", "-q", cwd]);
const service = await startCoordinationService({ log: new EventLog(join(scratch, "events.jsonl")), credentialDir: join(scratch, "credentials") });
let failed = false;
try {
  for (const target of targets) {
    for (const mode of modes) {
      const registry = new AdapterRegistry({ ...config.backends, [target.backend]: { ...config.backends[target.backend], mcp: mode } });
      const adapter = registry.get(target.backend);
      const agentId = `mcp-check-${target.backend}-${mode}`;
      const launch = service.registerAgent(agentId);
      const rawLogPath = join(scratch, `${agentId}.jsonl`);
      const result = await adapter.run({
        agentId, prompt: target.backend === "codex" ? CODEX_PROMPT : PROMPT, cwd, model: target.model, extraArgs: [], readOnly: !values.write, allowSubagents: false, writableDirs: [],
        env, timeoutMs: 180_000, rawLogPath, signal: new AbortController().signal,
        coordination: { ...launch, configDir: join(scratch, "config", launch.sessionId) },
      }, () => {});
      service.unregisterAgent(agentId);
      const listed = result.finalText.split("\n").map((line) => line.trim().replace(/^[-*]\s*/, "")).filter(Boolean);
      process.stdout.write(`\n${target.backend} (${adapter.command}) ${target.model}, mcp ${mode}: ${result.ok ? "ok" : `FAILED ${result.error ?? ""}`}\n`);
      for (const line of listed) process.stdout.write(`  ${line}\n`);
      const records = readFileSync(rawLogPath, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return {}; } });
      const called = [...new Set(records.map((record) => record.item as { type?: string; server?: string; tool?: string; status?: string; error?: { message?: string } } | undefined)
        .filter((item) => item?.type === "mcp_tool_call" && item.status !== "in_progress")
        .map((item) => `${item!.server}:${item!.tool} (${item!.status}${item!.error?.message ? `: ${item!.error.message.slice(0, 160)}` : ""})`))];
      if (target.backend === "codex") process.stdout.write(`  mcp calls in raw log: ${called.join(", ") || "none"}\n`);
      // Claude Code also reports the connected servers and tools in its init record.
      const init = records.find((record) => record.type === "system" && record.subtype === "init");
      let tools = result.ok ? listed : [];
      if (init && Array.isArray(init.mcp_servers)) {
        tools = (init.tools as string[]).filter((tool) => tool.startsWith("mcp__"));
        process.stdout.write(`  init mcp_servers: ${(init.mcp_servers as { name: string; status: string }[]).map((server) => `${server.name} (${server.status})`).join(", ") || "none"}\n`);
        process.stdout.write(`  init mcp tools: ${tools.join(", ") || "none"}\n`);
      }
      if (mode === "isolated") {
        const extra = tools.filter((line) => !COORDINATION_TOOLS.some((tool) => line.endsWith(tool)));
        const ok = tools.length > 0 && extra.length === 0 && (target.backend !== "codex" || called.some((call) => call.startsWith(`${launch.serverName}:`)));
        if (!ok) failed = true;
        process.stdout.write(ok ? "  isolation ok: only coordination tools\n" : `  UNEXPECTED: ${extra.join(", ") || "no tools listed"}\n`);
      }
    }
  }
} finally {
  await service.close();
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
