import { describe, expect, it } from "vitest";
import { classifyBackendFailure, describeBackendFailure } from "../src/agents/failure.js";
import { DEFAULT_CONFIG, applyBinaryOverrides, applySandboxOverride, mergeConfig } from "../src/config/config.js";

describe("classifyBackendFailure", () => {
  it.each([
    ["API Error: 400 Claude Code 2.1.238 does not support this model; version 2.1.280 or newer is required.", "cli_outdated"],
    ['API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-9"}}', "unsupported_model"],
    ["The model `gpt-7-nope` does not exist or you do not have access to it.", "unsupported_model"],
    ["Invalid API key · Please run /login", "auth"],
    ["unexpected status 401 Unauthorized: Incorrect API key provided", "auth"],
    ["Could not start claude: ENOENT (not installed or not on PATH)", "missing_binary"],
    ["Your credit balance is too low to access the Anthropic API.", "quota"],
    ["You've hit your usage limit. Try again later.", "quota"],
  ])("classifies %s", (error, kind) => {
    expect(classifyBackendFailure(error)?.kind).toBe(kind);
  });

  it.each([
    "Timed out after 45 min",
    "API Error: 429 rate_limit_error: Number of requests has exceeded your rate limit",
    "API Error: 529 overloaded_error",
    'gate "command" failed: 2 tests failed',
    undefined,
  ])("leaves transient or task-level errors to retries: %s", (error) => {
    expect(classifyBackendFailure(error)).toBeUndefined();
  });

  it("explains the failure with the backend, model and a fix", () => {
    const failure = classifyBackendFailure("does not support this model; version 2.1.280 or newer is required");
    if (!failure) throw new Error("expected a failure");
    const text = describeBackendFailure(failure, "claude-code", "claude-opus-5-5");
    expect(text).toContain("claude-code (claude-opus-5-5) cannot run");
    expect(text).toContain("--claude-bin");
  });
});

describe("applyBinaryOverrides", () => {
  it("prefers flags, then OCTOSWARM_*_BIN, then the config file, and expands ~", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { backends: { codex: { command: "/opt/codex" }, cursor: { command: "/opt/agent" } } });
    applyBinaryOverrides(config, { "claude-code": "~/tools/claude" }, { HOME: "/home/me", OCTOSWARM_CLAUDE_BIN: "/ignored", OCTOSWARM_CODEX_BIN: "/env/codex" });
    expect(config.backends["claude-code"]?.command).toBe("/home/me/tools/claude");
    expect(config.backends.codex?.command).toBe("/env/codex");
    expect(config.backends.cursor?.command).toBe("/opt/agent");
  });

  it("sets the Codex sandbox from OCTOSWARM_CODEX_SANDBOX, keeping the command", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { backends: { codex: { command: "/opt/codex" } } });
    applySandboxOverride(config, {});
    expect(config.backends.codex?.sandbox).toBeUndefined();
    applySandboxOverride(config, { OCTOSWARM_CODEX_SANDBOX: "bypass" });
    expect(config.backends.codex).toMatchObject({ command: "/opt/codex", sandbox: "bypass" });
    expect(() => applySandboxOverride(config, { OCTOSWARM_CODEX_SANDBOX: "off" })).toThrow(/OCTOSWARM_CODEX_SANDBOX/);
  });

  it("validates the preflight setting", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { preflight: false }).preflight).toBe(false);
    expect(() => mergeConfig(DEFAULT_CONFIG, { preflight: "no" })).toThrow(/preflight/);
  });
});
