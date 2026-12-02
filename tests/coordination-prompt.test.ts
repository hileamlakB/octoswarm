import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadTemplate, renderTemplate, shippedTemplatePath } from "../src/prompts/templates.js";

const dir = mkdtempSync(join(tmpdir(), "octo-prompt-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const VALUES = {
  taskId: "t1",
  title: "Title",
  continuation: undefined,
  subagentsEncouraged: false,
  subagentsAllowed: true,
  maxDepth: 2,
  workerModels: undefined,
  objective: "Do it",
  notes: undefined,
  startHere: undefined,
  definitionOfDone: "- done",
  branch: "b",
  integrationBranch: "i",
  runBranch: "i",
  ownedPaths: "`src/**`",
  maxMinutes: 30,
  maxCostUsd: 3,
  previousFailure: undefined,
  attempt: 1,
  fastTests: "  - `pnpm vitest run src/foo`",
  mergeChecks: "`pnpm test`",
  finalChecks: undefined,
  queueNote: undefined,
  memory: "(none)",
  autonomous: false,
  resources: undefined,
  pollSeconds: 240,
  heavyWaitSeconds: 200,
  maxToolOutputTokens: 4000,
  ideasRegister: "book/src/ideas.md",
};

describe("worker prompt coordination text", () => {
  const text = readFileSync(shippedTemplatePath("worker"), "utf8");

  it("names all six tools and leaves their use to the agent", () => {
    for (const tool of ["send(", "inbox(", "claim(", "renew(", "release(", "who_has("]) expect(text).toContain(`\`${tool}`);
    expect(text).toContain("optional");
    expect(text).toContain("You may message when it changes someone else's work, or claim shared paths before editing them.");
    expect(text).toMatch(/Subagents you start act under your identity/);
    expect(text).not.toMatch(/\b(must|always) (send|claim|message|use)/i);
  });

  it("no longer says workers cannot communicate", () => {
    expect(text).not.toMatch(/no channel to talk/i);
  });

  it("renders with the existing template variables", () => {
    const rendered = renderTemplate(text, VALUES, "worker");
    expect(rendered).toContain("## Coordination tools");
    expect(rendered).not.toContain("{{");
  });

  it("is still replaced by a repository's own worker template", () => {
    mkdirSync(join(dir, ".octoswarm", "prompts"), { recursive: true });
    writeFileSync(join(dir, ".octoswarm", "prompts", "worker.md"), "# {{taskId}}\nHouse rules only.\n");
    const loaded = loadTemplate(dir, "worker");
    expect(loaded.custom).toBe(true);
    expect(loaded.text).not.toContain("Coordination tools");
  });
});
