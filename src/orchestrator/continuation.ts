/**
 * When a worker ends its turn before its work is done: subagents still running (they stop with
 * the worker's process), or its own summary says it is still waiting or unfinished. The
 * orchestrator then resumes the same backend session instead of merging the attempt as done.
 */

export interface UnfinishedEvidence {
  /** Wording that on its own says the work is not finished ("I'm still waiting on the subagent"). */
  strong: string[];
  /** Wording that only counts together with cut-off subagents ("TODO", "not yet"). */
  weak: string[];
}

const SUBAGENT = String.raw`(?:sub-?agents?|background (?:agents?|tasks?)|helper agents?)`;
const DETERMINER = String.raw`(?:the |my |a |its |their |both |all |these |those )?`;
const FEW_WORDS = String.raw`(?:[\w'-]+ ){0,3}?`;

/** Each matches inside one sentence. `negatable`: a "no"/"not"/"nothing" just before it cancels it. */
const STRONG_PATTERNS: { pattern: RegExp; negatable: boolean }[] = [
  // "I'm still waiting on the mock-game subagent", "we are waiting for the review"
  { pattern: /\b(?:I'?m|I am|we'?re|we are) (?:still )?waiting\b/i, negatable: true },
  // A sentence that opens with "Still waiting ..." (first person left out)
  { pattern: /(?:^|[.!?:]\s+|\n\s*(?:[-*]\s+)?)still waiting\b/i, negatable: false },
  // "waiting on the mock-game subagent", "wait for both background agents"
  { pattern: new RegExp(String.raw`\bwait(?:ing)? (?:on|for) ${DETERMINER}${FEW_WORDS}${SUBAGENT}`, "i"), negatable: true },
  // "Both subagents are still running", "the background task is still in progress"
  { pattern: new RegExp(String.raw`\b${SUBAGENT}\b[^.!?\n]{0,60}?\bstill (?:running|working|in progress|going)\b`, "i"), negatable: true },
  { pattern: new RegExp(String.raw`\bstill (?:running|working) in the background\b`, "i"), negatable: true },
  // "once the subagent finishes", "when the test-writer subagent reports back"
  {
    pattern: new RegExp(String.raw`\b(?:once|when|after|until) ${DETERMINER}${FEW_WORDS}${SUBAGENT} (?:finish|finishes|is done|are done|completes?|returns?|reports?|comes? back|gets? back)\b`, "i"),
    negatable: false,
  },
  // "I haven't finished", "we did not complete"
  { pattern: /\b(?:I|we) (?:have not|haven'?t|did not|didn'?t) (?:yet )?(?:finished|completed|done)\b/i, negatable: false },
  // "I still need to finish", "I'll continue once ..."
  { pattern: /\b(?:I|we) still need to (?:finish|complete|do)\b/i, negatable: false },
  { pattern: /\b(?:I'?ll|I will|we'?ll|we will) (?:finish|continue|resume|pick (?:this|it) (?:back )?up) (?:once|when|after|later|next time)\b/i, negatable: false },
];

const WEAK_PATTERNS: RegExp[] = [/\bTODO\b(?!\.md|s\b)/, /\bnot (?:yet|finished|complete|done)\b/i, /\bunfinished\b/i, /\bincomplete\b/i, /\bremaining work\b/i, /\bstill (?:pending|to do)\b/i];

const NEGATION = /\b(?:no|not|nothing|none|never|without|nobody)\b|n't\b/i;

function sentenceStart(text: string, index: number): number {
  const before = text.slice(0, index);
  const boundary = Math.max(before.lastIndexOf(". "), before.lastIndexOf("! "), before.lastIndexOf("? "), before.lastIndexOf("\n"));
  return boundary < 0 ? 0 : boundary + 1;
}

function negated(text: string, index: number): boolean {
  const start = Math.max(sentenceStart(text, index), index - 30);
  return NEGATION.test(text.slice(start, index));
}

function excerpt(text: string, index: number, length: number): string {
  const start = sentenceStart(text, index);
  const ends = [". ", "! ", "? ", "\n"].map((mark) => text.indexOf(mark, index + length)).filter((value) => value >= 0);
  const end = ends.length > 0 ? Math.min(...ends) + 1 : text.length;
  const sentence = text.slice(start, end).replace(/\s+/g, " ").trim();
  return sentence.length > 200 ? `${sentence.slice(0, 197)}...` : sentence;
}

/** Strips fenced and inline code: identifiers there ("waitForSubagent", "TODO.md") are not claims. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

/** Finds wording in a worker's summary or handoff that says its work is not finished. */
export function unfinishedEvidence(text: string): UnfinishedEvidence {
  const body = prose(text);
  const strong = new Set<string>();
  const weak = new Set<string>();
  for (const { pattern, negatable } of STRONG_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    for (const match of body.matchAll(new RegExp(pattern.source, flags))) {
      const index = match.index + (match[0].length - match[0].trimStart().length);
      if (negatable && negated(body, index)) continue;
      strong.add(excerpt(body, index, match[0].trim().length));
    }
  }
  for (const pattern of WEAK_PATTERNS) {
    for (const match of body.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
      if (negated(body, match.index)) continue;
      weak.add(excerpt(body, match.index, match[0].length));
    }
  }
  return { strong: [...strong], weak: [...weak].filter((item) => !strong.has(item)) };
}

/**
 * The words that show the work is unfinished, if they do: strong wording on its own, weak
 * wording only when subagents were also cut off.
 */
export function unfinishedReason(evidence: UnfinishedEvidence, cutOff: boolean): string | undefined {
  const quotes = evidence.strong.length > 0 ? evidence.strong : cutOff ? evidence.weak : [];
  return quotes.length > 0 ? quotes.slice(0, 2).map((quote) => `"${quote}"`).join(" ") : undefined;
}

function titleList(titles: string[]): string {
  const quoted = titles.map((title) => `"${title}"`);
  if (quoted.length <= 1) return quoted.join("");
  return `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

export function cutOffMessage(titles: string[]): string {
  const subject = titles.length === 1 ? `Your subagent ${titleList(titles)} was` : `Your subagents ${titleList(titles)} were`;
  return [
    `${subject} still running when you ended your turn and ${titles.length === 1 ? "has" : "have"} been stopped. Either redo that work yourself or start ${titles.length === 1 ? "it" : "them"} again and wait for ${titles.length === 1 ? "its" : "their"} results before finishing.`,
    "Never end your turn while a subagent is still running. When the work is done, commit it and update HANDOFF.md as your brief says.",
  ].join("\n\n");
}

/** Resumes a session with the user's messages: after an interrupt, or when they arrived as the turn ended. */
export function steerMessage(interrupted: boolean, messages: string[]): string {
  const lead = interrupted
    ? "Octoswarm stopped your turn to give you a message from the user. Read it, then continue your task with it in mind."
    : messages.length === 1
      ? "A message from the user arrived as you ended your turn. Act on it, then finish your task as your brief says (commit, HANDOFF.md)."
      : "Messages from the user arrived as you ended your turn. Act on them, then finish your task as your brief says (commit, HANDOFF.md).";
  return [lead, ...messages].join("\n\n");
}

/** Resumes a caller after the managed agents it spawned settled. */
export function managedChildrenMessage(report: string): string {
  return [
    "You ended your turn while managed agents you spawned were still running. Octoswarm waited for them; here is how each one ended:",
    report,
    "Review their results (merged ones are already in your branch: check `git log`), finish your own work, then commit and update HANDOFF.md as your brief says.",
  ].join("\n\n");
}

export function unfinishedMessage(evidence: string): string {
  return [
    `You ended your turn, but your summary says the work is not finished: ${evidence}`,
    "Finish the remaining work now. If you start subagents, wait for their results before you finish. When the work is done, commit it and update HANDOFF.md as your brief says. If something outside your control blocks you, write BLOCKED.md as your brief says instead of ending your turn.",
  ].join("\n\n");
}
