import { describe, expect, it } from "vitest";
import { markdownBlocks } from "../ui/src/lib/markdown.js";

describe("markdownBlocks", () => {
  it("keeps a table row cut off mid-way as text after the table", () => {
    // Memory entries are capped at a fixed length, so a long PLAN.md often ends inside a table row.
    const text = ["# Plan", "", "| id | title |", "| --- | --- |", "| a | first |", "| ev-extract-nutrition | Evidence extraction: creatine and nutrit"].join("\n");
    expect(markdownBlocks(text)).toEqual([
      { kind: "heading", level: 1, text: "Plan" },
      { kind: "table", header: ["id", "title"], rows: [["a", "first"]] },
      { kind: "paragraph", lines: ["| ev-extract-nutrition | Evidence extraction: creatine and nutrit"] },
    ]);
  });

  it("treats pipe lines that are not a table as paragraphs", () => {
    expect(markdownBlocks("| lonely row |")).toEqual([{ kind: "paragraph", lines: ["| lonely row |"] }]);
    expect(markdownBlocks("|no closing pipe", true)).toEqual([{ kind: "paragraph", lines: ["|no closing pipe"] }]);
    expect(markdownBlocks("intro\n  | indented\noutro")).toEqual([
      { kind: "paragraph", lines: ["intro"] },
      { kind: "paragraph", lines: ["  | indented", "outro"] },
    ]);
  });

  it("parses headings, lists, code, tables and labels", () => {
    const text = ["## Title", "- one", "* two", "", "1. three", "```", "x | y", "```", "| h |", "| - |", "| c |", "Planner notes: done", "more"].join("\n");
    expect(markdownBlocks(text)).toEqual([
      { kind: "heading", level: 2, text: "Title" },
      { kind: "list", ordered: false, items: ["one", "two"] },
      { kind: "list", ordered: true, items: ["three"] },
      { kind: "code", body: "x | y" },
      { kind: "table", header: ["h"], rows: [["c"]] },
      { kind: "paragraph", label: "Planner notes", lines: ["done", "more"] },
    ]);
    expect(markdownBlocks("Planner notes: done", true)).toEqual([{ kind: "paragraph", lines: ["Planner notes: done"] }]);
  });

  it("parses every capped PLAN.md length without stalling", () => {
    const row = (n: number) => `| task-${n} | Evidence extraction for topic ${n} | running | \`data/derived/${n}.csv\` |`;
    const plan = ["# Plan", "", "| id | title | status | output |", "| --- | --- | --- | --- |", ...Array.from({ length: 200 }, (_, n) => row(n))].join("\n");
    for (let cap = 0; cap <= 2_000; cap++) expect(markdownBlocks(plan.slice(0, cap)).length).toBeLessThanOrEqual(cap + 1);
  });
});
