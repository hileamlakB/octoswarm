/**
 * Reading a run's goal: its title, a one-line summary, and the parts a harness wraps around the
 * actual request. Shared with the browser bundle, so it must stay dependency-free.
 */

/** A goal's title: its first line or sentence, without backticks, cut to `max` characters. */
export function goalHeadline(goal: string, max = 96): string {
  const first = goal.replace(/`/g, "").trim().split(/\n|:\s|\.\s/)[0]?.trim() ?? "";
  return clip(first, max);
}

export interface GoalSetting {
  /** Front matter key; absent for a line of the preamble's list. */
  key?: string;
  text: string;
}

export interface GoalParts {
  /** `key: value` lines between `---` fences at the very top. */
  frontMatter: { key: string; value: string }[];
  /** Run instructions a harness put before the request, e.g. "This goal runs under Octoswarm: ...". */
  preamble?: string;
  /** What the run is about: the goal without front matter and preamble. */
  body: string;
}

export interface RunTitleInput {
  goal: string;
  /** Set with `octoswarm run --title`. */
  title?: string;
  /** The planner's title for the run. */
  plannerTitle?: string;
}

const TITLE_MAX = 80;
const DERIVED_MAX = 60;
const SUMMARY_MAX = 160;

const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const PREAMBLE_START = /^(?:this (?:goal|run|task) (?:runs|is running) (?:under|in|with) octoswarm|you are (?:running|working) (?:under|inside|in) octoswarm|octoswarm run instructions|the user'?s choices for this run)/i;
const PREAMBLE_HANDOFF = /\bfollows[.:]?(?:\s|$)/i;
const NAMED = /\b(?:build(?:ing)?|creat(?:e|ing)|mak(?:e|ing)|writ(?:e|ing)|ship(?:ping)?|develop(?:ing)?|design(?:ing)?)\s+(?:a |an |the )?(?:new )?(?:\w+ ){0,2}(?:called |named )?["\u201c]([^"\u201d\n]{2,40})["\u201d]/i;
const LEAD_IN = /^(?:please\s+|(?:your|the) (?:task|job|goal) is to\s+|i(?:'d| would) like you to\s+|i want you to\s+|we need to\s+|(?:goal|task|objective)\s*:\s*)/i;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}\u2026`;
}

/** Markdown and quoting noise removed, whitespace collapsed. */
function plain(text: string): string {
  return text
    .replace(/`/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(LIST_ITEM, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function blocks(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);
}

function splitFrontMatter(goal: string): { frontMatter: GoalParts["frontMatter"]; rest: string } {
  const lines = goal.replace(/^\s*\n/, "").split("\n");
  if (!/^\s*-{3,}\s*$/.test(lines[0] ?? "")) return { frontMatter: [], rest: goal };
  const end = lines.findIndex((line, index) => index > 0 && /^\s*-{3,}\s*$/.test(line));
  if (end < 2) return { frontMatter: [], rest: goal };
  const pairs = lines.slice(1, end).filter((line) => line.trim());
  const parsed = pairs.map((line) => /^\s*([A-Za-z][\w -]{0,40}?)\s*:\s*(.*?)\s*$/.exec(line));
  if (parsed.some((match) => !match)) return { frontMatter: [], rest: goal };
  return {
    frontMatter: parsed.map((match) => ({ key: (match?.[1] ?? "").trim(), value: (match?.[2] ?? "").replace(/^["']|["']$/g, "") })),
    rest: lines.slice(end + 1).join("\n"),
  };
}

/** Splits off front matter and a boilerplate preamble, so titles come from what the run is about. */
export function splitGoal(goal: string): GoalParts {
  const { frontMatter, rest } = splitFrontMatter(goal);
  const lines = rest.split("\n");
  const rule = lines.findIndex((line) => RULE.test(line));
  if (rule > 0) {
    const before = lines.slice(0, rule).join("\n").trim();
    const after = lines.slice(rule + 1).join("\n").trim();
    if (after && /octoswarm/i.test(before) && (PREAMBLE_START.test(before) || PREAMBLE_HANDOFF.test(before))) {
      return { frontMatter, preamble: before, body: after };
    }
  }
  const parts = blocks(rest);
  let skipped = 0;
  while (skipped < parts.length) {
    const block = parts[skipped] ?? "";
    const continues = skipped > 0 && (block.split("\n").every((line) => LIST_ITEM.test(line)) || PREAMBLE_HANDOFF.test(block));
    if (!PREAMBLE_START.test(block) && !continues) break;
    skipped++;
  }
  if (skipped === 0 || skipped === parts.length) return { frontMatter, body: rest.trim() };
  return { frontMatter, preamble: parts.slice(0, skipped).join("\n\n"), body: parts.slice(skipped).join("\n\n") };
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim())?.trim() ?? "";
}

/** A title the goal states itself: `title:` in front matter or as its first line, or a leading `# Heading`. */
export function explicitGoalTitle(goal: string): string | undefined {
  const parts = splitGoal(goal);
  const fromFront = parts.frontMatter.find((pair) => pair.key.toLowerCase() === "title")?.value.trim();
  if (fromFront) return clip(plain(fromFront), TITLE_MAX);
  for (const text of [goal.trim(), parts.body]) {
    const line = firstLine(text);
    const match = /^title\s*:\s*(.+)$/i.exec(line) ?? /^#\s+(.+?)\s*#*$/.exec(line);
    if (match?.[1]?.trim()) return clip(plain(match[1]), TITLE_MAX);
  }
  return undefined;
}

/** The goal body without a leading `title:` line or `# Heading` (the title shows those). */
function bodyAfterTitle(body: string): string {
  const lines = body.split("\n");
  const index = lines.findIndex((line) => line.trim());
  if (index >= 0 && /^(?:title\s*:|#\s)/i.test(lines[index]?.trim() ?? "")) lines.splice(index, 1);
  return lines.join("\n").trim();
}

function sentences(paragraph: string): string[] {
  return plain(paragraph)
    .split(/(?<=[.!?])\s+(?=["\u201c]?[A-Z])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A short title from the goal's words: a quoted project name, else its first sentence. */
export function derivedGoalTitle(goal: string, max = DERIVED_MAX): string {
  const body = bodyAfterTitle(splitGoal(goal).body);
  const named = NAMED.exec(body.split(/\n\s*\n/).slice(0, 2).join(" "));
  if (named?.[1]?.trim()) return clip(named[1].trim(), max);
  const first = blocks(body).map((block) => plain(firstLine(block))).find(Boolean) ?? "";
  const sentence = first.split(/(?<=[.!?])\s+|:\s/)[0]?.replace(/[.!?]$/, "") ?? "";
  return clip(capitalize(sentence.replace(LEAD_IN, "")), max);
}

/** The run's title: `--title`, a title in the goal, the planner's title, then one derived from the goal. */
export function runTitle({ goal, title, plannerTitle }: RunTitleInput): string {
  const flag = title?.trim();
  if (flag) return clip(plain(flag), TITLE_MAX);
  const stated = explicitGoalTitle(goal);
  if (stated) return stated;
  const planned = plannerTitle?.trim();
  if (planned) return clip(plain(planned), TITLE_MAX);
  return derivedGoalTitle(goal) || "Untitled run";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** What a sentence adds beyond the title: the part after a quoted name or after the title's words. */
function beyondTitle(sentence: string, title: string): string {
  const text = sentence.replace(LEAD_IN, "");
  if (!title) return text;
  const quoted = new RegExp(`["\u201c]${escapeRegExp(title)}["\u201d],?\\s+`, "i").exec(text);
  if (quoted) return text.slice(quoted.index + quoted[0].length);
  if (text.toLowerCase().startsWith(title.toLowerCase())) return text.slice(title.length).replace(/^[\s:,;.\-\u2013\u2014]+/, "");
  return text;
}

/** One line on what the run is about: the goal's first sentence, minus what the title already says. */
export function goalSummary(goal: string, title: string, max = SUMMARY_MAX): string {
  const body = bodyAfterTitle(splitGoal(goal).body);
  const key = title.replace(/\u2026$/, "").trim();
  for (const block of blocks(body)) {
    if (block.split("\n").every((line) => LIST_ITEM.test(line) || !line.trim())) continue;
    for (const sentence of sentences(block)) {
      const rest = beyondTitle(sentence, key);
      if (rest.split(/\s+/).filter((word) => /\w/.test(word)).length < 3) continue;
      return clip(capitalize(rest), max);
    }
  }
  return "";
}

/** Settings the goal spells out: front matter (besides the title) and the preamble's list. */
export function goalSettings(goal: string): GoalSetting[] {
  const parts = splitGoal(goal);
  const settings: GoalSetting[] = parts.frontMatter.filter((pair) => pair.key.toLowerCase() !== "title").map((pair) => ({ key: pair.key, text: pair.value }));
  const items: string[] = [];
  for (const line of (parts.preamble ?? "").split("\n")) {
    if (LIST_ITEM.test(line)) items.push(line.replace(LIST_ITEM, "").trim());
    else if (items.length > 0 && /^\s{2,}\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return [...settings, ...items.filter(Boolean).map((text) => ({ text }))];
}
