/**
 * Prompt templates. Policy text (how to split work, when to use subagents, ...) lives in
 * editable Markdown, not in code: shipped defaults in `prompts/`, replaced per repository by
 * `.octoswarm/prompts/<name>.md`. Code only fills in facts and appends the output contracts the
 * parsers rely on.
 *
 * Syntax: `{{name}}` inserts a value; `{{#name}}...{{/name}}` keeps the block when the value is
 * truthy, `{{^name}}...{{/name}}` when it is falsy.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR } from "../name.js";

export type TemplateName = "planner" | "worker";
export const TEMPLATE_NAMES: readonly TemplateName[] = ["planner", "worker"];

export type TemplateValue = string | number | boolean | undefined;

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

const SECTION = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/;
const VARIABLE = /\{\{(\w+)\}\}/g;

function truthy(value: TemplateValue): boolean {
  return value !== undefined && value !== false && value !== "" && value !== 0;
}

export function renderTemplate(template: string, values: Record<string, TemplateValue>, source = "template"): string {
  let text = template;
  for (let match = SECTION.exec(text); match; match = SECTION.exec(text)) {
    const [whole, kind, name = "", body = ""] = match;
    if (!(name in values)) throw new TemplateError(`${source}: unknown section {{${kind}${name}}}. Known: ${Object.keys(values).join(", ")}`);
    const keep = kind === "#" ? truthy(values[name]) : !truthy(values[name]);
    text = text.slice(0, match.index) + (keep ? body : "") + text.slice(match.index + whole.length);
  }
  const rendered = text.replace(VARIABLE, (_, name: string) => {
    if (!(name in values)) throw new TemplateError(`${source}: unknown variable {{${name}}}. Known: ${Object.keys(values).join(", ")}`);
    const value = values[name];
    return value === undefined || value === false ? "" : String(value);
  });
  return rendered.replace(/\n{3,}/g, "\n\n");
}

/** Shipped defaults sit in `prompts/` at the package root, two levels above this module in src/ and dist/. */
export function shippedTemplatePath(name: TemplateName): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "prompts", `${name}.md`);
}

export function repoTemplatePath(repo: string, name: TemplateName): string {
  return join(repo, STATE_DIR, "prompts", `${name}.md`);
}

export interface LoadedTemplate {
  name: TemplateName;
  text: string;
  path: string;
  custom: boolean;
}

export function loadTemplate(repo: string, name: TemplateName): LoadedTemplate {
  const custom = repoTemplatePath(repo, name);
  const path = existsSync(custom) ? custom : shippedTemplatePath(name);
  if (!existsSync(path)) throw new TemplateError(`Prompt template not found: ${path}`);
  return { name, text: readFileSync(path, "utf8"), path, custom: path === custom };
}
