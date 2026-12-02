import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "./slugify.js";

test("joins words with hyphens", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
});

test("trims leading and trailing separators", () => {
  assert.equal(slugify("  -- Octoswarm --  "), "octoswarm");
});

test("transliterates accented letters", () => {
  assert.equal(slugify("Crème brûlée à la carte"), "creme-brulee-a-la-carte");
});
