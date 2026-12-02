import { describe, expect, it } from "vitest";
import { groupBatches, type BatchCandidate } from "../src/merge/batch.js";

type C = BatchCandidate;

const cand = (taskId: string, paths: string[], dependsOn: string[] = []): C => ({
  taskId,
  paths,
  dependsOn,
});

describe("groupBatches", () => {
  it("packs disjoint paths into one batch up to maxSize", () => {
    const input = [cand("a", ["x"]), cand("b", ["y"]), cand("c", ["z"])];
    expect(groupBatches(input, 3)).toEqual([input]);
    expect(groupBatches(input, 2)).toEqual([[input[0], input[1]], [input[2]]]);
  });

  it("sends overlapping paths to a later batch", () => {
    const input = [cand("a", ["shared"]), cand("b", ["shared"]), cand("c", ["other"])];
    const batches = groupBatches(input, 3);
    expect(batches).toEqual([[input[0], input[2]], [input[1]]]);
  });

  it("maxSize 1 puts every candidate in its own batch", () => {
    const input = [cand("a", ["x"]), cand("b", ["y"])];
    expect(groupBatches(input, 1)).toEqual([[input[0]], [input[1]]]);
    expect(groupBatches(input, 0)).toEqual([[input[0]], [input[1]]]);
  });

  it("keeps a dependent after its dependency in the same batch", () => {
    const input = [cand("dep", ["d"]), cand("child", ["c"], ["dep"])];
    const batches = groupBatches(input, 2);
    expect(batches).toEqual([[input[0], input[1]]]);
    expect(batches[0]!.map((item) => item.taskId)).toEqual(["dep", "child"]);
  });

  it("never places a dependent in an earlier batch than its dependency", () => {
    const input = [
      cand("a", ["block"]),
      cand("dep", ["block"]),
      cand("child", ["only-child"], ["dep"]),
    ];
    const batches = groupBatches(input, 4);
    expect(batches[0]!.map((item) => item.taskId)).toEqual(["a"]);
    expect(batches[1]!.map((item) => item.taskId)).toEqual(["dep", "child"]);
  });

  it("reorders priority inversion before batching", () => {
    const input = [cand("child", ["c"], ["dep"]), cand("dep", ["d"])];
    const batches = groupBatches(input, 2);
    expect(batches).toEqual([[input[1], input[0]]]);
    expect(batches[0]!.map((item) => item.taskId)).toEqual(["dep", "child"]);
  });

  it("ignores dependencies not in the input", () => {
    const input = [cand("solo", ["x"], ["missing"])];
    expect(groupBatches(input, 2)).toEqual([[input[0]]]);
  });

  it("does not throw on dependency cycles", () => {
    const input = [cand("a", ["x"], ["b"]), cand("b", ["y"], ["a"])];
    expect(() => groupBatches(input, 2)).not.toThrow();
    const batches = groupBatches(input, 2);
    expect(batches.flat()).toHaveLength(2);
  });

  it("treats empty paths as disjoint from everything", () => {
    const input = [cand("a", []), cand("b", ["x"]), cand("c", [])];
    expect(groupBatches(input, 3)).toEqual([input]);
  });

  it("does not mutate the input array or candidate objects", () => {
    const a = cand("a", ["x"]);
    const b = cand("b", ["y"]);
    const input = [a, b];
    const snapshot = JSON.stringify(input);
    groupBatches(input, 2);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(a.paths).toEqual(["x"]);
  });

  it("preserves merge priority among independent tasks", () => {
    const input = [cand("first", ["a"]), cand("second", ["b"]), cand("third", ["c"])];
    const batches = groupBatches(input, 3);
    expect(batches[0]!.map((item) => item.taskId)).toEqual(["first", "second", "third"]);
  });
});
