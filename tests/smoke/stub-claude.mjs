#!/usr/bin/env node
// A stand-in for the Claude Code CLI, for offline smoke tests of an installed Octoswarm (npm
// tarball or Docker image). No model is called. It speaks just enough `claude -p
// --output-format stream-json` for one worker: it appends a line to SMOKE.md in its working
// directory, writes HANDOFF.md and reports success.
//
//   octoswarm run "smoke" --solo --worker claude-code:stub --claude-bin tests/smoke/stub-claude.mjs --no-preflight --no-ui
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("0.0.0-stub (Claude Code stub)\n");
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write("Usage: claude [options]\n  -p, --print\n  --output-format <format>\n  --mcp-config <configs...>\n");
  process.exit(0);
}

const prompt = readFileSync(0, "utf8");
const session = randomUUID();
const model = args[args.indexOf("--model") + 1] ?? "stub";
const emit = (record) => process.stdout.write(`${JSON.stringify({ ...record, session_id: session })}\n`);

emit({ type: "system", subtype: "init", cwd: process.cwd(), model, permissionMode: "bypassPermissions", claude_code_version: "0.0.0-stub" });
emit({ type: "assistant", message: { model, role: "assistant", content: [{ type: "text", text: "Stub agent: no model was called." }], usage: { input_tokens: 1, output_tokens: 1 } }, parent_tool_use_id: null });
appendFileSync("SMOKE.md", `stub agent ran (${prompt.length} prompt chars)\n`);
writeFileSync("HANDOFF.md", "## Summary\nStub agent appended a line to SMOKE.md. No model was called.\n");
emit({ type: "result", subtype: "success", is_error: false, result: "Wrote SMOKE.md and HANDOFF.md.", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
