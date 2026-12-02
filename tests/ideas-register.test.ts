import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/config/config.js";
import type { TaskSpec } from "../src/events/types.js";
import { plannerBrief, workerBrief } from "../src/orchestrator/briefs.js";
import { shippedTemplatePath } from "../src/prompts/templates.js";
import { requestNotice } from "../src/requests/requests.js";
import { createRunState } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const spec: TaskSpec = { id: "lit", title: "Read", objective: "Read papers", ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", reason: "r", revision: 1 };
const worker = readFileSync(shippedTemplatePath("worker"), "utf8");
const planner = readFileSync(shippedTemplatePath("planner"), "utf8");
const workerInput = { template: worker, task: spec, branch: "b", integrationBranch: "i", memory: { text: "", slices: [] }, attempt: 1, subagents: "allowed" as const };
const plannerInput = { template: planner, goal: "g", memory: { text: "", slices: [] }, state: createRunState(), trigger: "t", revision: 2, catalog: "", overrides: "" };

describe("ideas register", () => {
  it("is off by default and parses a repository path", () => {
    expect(DEFAULT_CONFIG.ideas).toEqual({});
    const dir = tempDir("octo-ideas-");
    writeFileSync(join(dir, "good.json"), JSON.stringify({ ideas: { register: "./book/src/ideas.md" } }));
    expect(loadConfig(dir, join(dir, "good.json")).config.ideas).toEqual({ register: "book/src/ideas.md" });
    for (const register of ["/etc/ideas.md", "../ideas.md", ""]) {
      writeFileSync(join(dir, "bad.json"), JSON.stringify({ ideas: { register } }));
      expect(() => loadConfig(dir, join(dir, "bad.json"))).toThrow(/ideas.register/);
    }
  });

  it("adds the register to planner and worker briefs only when set", () => {
    expect(workerBrief(workerInput)).not.toContain("## Ideas register");
    expect(plannerBrief(plannerInput)).not.toContain("Ideas register");
    const brief = workerBrief({ ...workerInput, ideasRegister: "book/src/ideas.md" });
    expect(brief).toContain("## Ideas register");
    expect(brief).toContain("`book/src/ideas.md`");
    expect(brief).toContain("needs-lab");
    expect(plannerBrief({ ...plannerInput, ideasRegister: "book/src/ideas.md" })).toContain("- Ideas register (`book/src/ideas.md`)");
  });
});

describe("inbox and request discipline in the prompts", () => {
  it("keeps plan and status summaries out of the inbox and asks what was tried before a request", () => {
    const brief = plannerBrief(plannerInput);
    expect(brief).toContain("Never post your plan");
    expect(brief).toContain("`triedAlready`");
    expect(workerBrief(workerInput)).toContain("Never for plans, status or progress summaries");
    expect(workerBrief(workerInput)).toContain("public mirrors, open-access copies");
  });

  it("shows what was tried in the request's inbox notice", () => {
    const notice = requestNotice({ id: "r1", type: "credential", title: "Keys", why: "w", provide: "p", dropPath: "/s/k.env", workaround: "w", triedAlready: "Checked the public mirror; it has no 2024 release.", unblocks: [], commands: ["octoswarm request fulfill r1"] });
    expect(notice.body).toContain("**Tried already:** Checked the public mirror");
  });
});
