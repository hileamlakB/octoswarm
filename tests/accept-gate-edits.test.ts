import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { restoreGateEdits } from "../src/orchestrator/integration.js";
import { gatePassKey } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

describe("restoreGateEdits", () => {
  it("restores tracked files a gate modified on a tree that passed, so an accepted branch keeps its passes", async () => {
    const dir = tempDir("octo-gate-edits-");
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "model.glb.import"), "uid=1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "asset");
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    writeFileSync(join(dir, "model.glb.import"), "uid=2\n");
    writeFileSync(join(dir, "scratch.log"), "untracked\n");

    expect(await restoreGateEdits({ gatePasses: {} }, dir)).toBeUndefined();
    expect(readFileSync(join(dir, "model.glb.import"), "utf8")).toBe("uid=2\n");

    expect(await restoreGateEdits({ gatePasses: { [gatePassKey("command: npm test", tree)]: 7 } }, dir)).toEqual(["model.glb.import"]);
    expect(readFileSync(join(dir, "model.glb.import"), "utf8")).toBe("uid=1\n");
    expect(git(dir, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(await restoreGateEdits({ gatePasses: { [gatePassKey("command: npm test", tree)]: 7 } }, dir)).toBeUndefined();
  });
});
