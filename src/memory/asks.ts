/**
 * Decisions an agent asks the user to make, and notes it leaves for whoever comes next.
 *
 * A decision is a real question with lettered options and a recommended default; a note is a
 * statement (caveat, risk, FYI) that is never shown as a question. Older handoffs and plans had
 * one "Open questions" list for both: an item phrased as a question becomes a decision without
 * options, anything else a note. Dependency-free, so the browser can fold old logs the same way.
 */
import type { DecisionAsk } from "../events/types.js";

const OPTION_KEYS = ["A", "B", "C", "D", "E", "F"];

/** "[auth] Which database?" -> "Which database?" */
export function stripProvenance(text: string): string {
  return text.replace(/^\[[^\]]+\]\s*/, "");
}

/** Ends with a question mark, allowing closing quotes, brackets or emphasis after it. */
export function isPhrasedAsQuestion(text: string): boolean {
  return /\?[\s"'\u201d\u2019)\]*_`]*$/.test(text.trim());
}

/** A legacy "Open questions" item: a decision without options when phrased as a question, else a note. */
export function classifyLegacy(text: string): { decision: DecisionAsk } | { note: string } {
  const trimmed = text.trim();
  return isPhrasedAsQuestion(trimmed) ? { decision: { question: trimmed, options: [] } } : { note: trimmed };
}

/** "A) Postgres B) SQLite; C) both" -> three options. Only `X)` markers split an inline list. */
export function parseInlineOptions(text: string): { key: string; text: string }[] {
  const marks = [...text.matchAll(/(?:^|\s)\(?([A-F])\)\s+/g)];
  return marks.flatMap((mark, index) => {
    const start = (mark.index ?? 0) + mark[0].length;
    const end = marks[index + 1]?.index ?? text.length;
    const body = text.slice(start, end).trim().replace(/[;,]$/, "").trim();
    return body ? [{ key: mark[1] as string, text: body }] : [];
  });
}

/** Resolves a recommendation ("A", "B, because...", "(A)", the option's text, or a 0-based index). */
export function matchOption(options: readonly { key: string; text: string }[], value: unknown): { key: string; rest: string } | undefined {
  if (typeof value === "number") {
    const option = options[value];
    return option ? { key: option.key, rest: "" } : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const lettered = /^(?:option\s+)?\(?([A-Fa-f])\)?(?=$|[\s,.:;)\-])[\s,.:;)\-]*(?:because\s+)?(.*)$/i.exec(trimmed);
  if (lettered) {
    const key = (lettered[1] as string).toUpperCase();
    if (options.some((option) => option.key === key)) return { key, rest: (lettered[2] ?? "").trim() };
  }
  const byText = options.find((option) => option.text.toLowerCase() === trimmed.toLowerCase());
  return byText ? { key: byText.key, rest: "" } : undefined;
}

/** Letters a plain list of option texts. */
export function letterOptions(texts: readonly string[]): { key: string; text: string }[] {
  return texts
    .map((text) => text.trim())
    .filter(Boolean)
    .slice(0, OPTION_KEYS.length)
    .map((text, index) => ({ key: OPTION_KEYS[index] as string, text: text.replace(/^\(?[A-F]\)\s+/, "") }));
}

const LINE_PREFIX = /^\s*(?:[-*]\s+)?/;

/**
 * Parses one "Needs a decision" item:
 *
 *   - Q: Which database should the service use?
 *     Options: A) Postgres B) SQLite
 *     Recommended: A, because the deploy target already runs it
 *     If no answer: Postgres
 *
 * Options may also be one per line ("A) Postgres"). An item that is neither phrased as a question
 * nor has options is a statement, and is returned as a note.
 */
export function parseAskItem(lines: readonly string[]): { decision: DecisionAsk } | { note: string } | undefined {
  const [first, ...rest] = lines.map((line) => line.replace(LINE_PREFIX, "").trim()).filter(Boolean);
  if (!first) return undefined;
  let question = first.replace(/^(?:Q|Question)\s*[:.]\s*/i, "");
  const options: { key: string; text: string }[] = [];
  let recommended: string | undefined;
  let reason: string | undefined;
  let ifUnanswered: string | undefined;
  let recommendation: string | undefined;
  for (const line of rest) {
    const optionsLine = /^Options?\s*:\s*(.*)$/i.exec(line);
    if (optionsLine) {
      options.push(...parseInlineOptions(optionsLine[1] ?? ""));
      continue;
    }
    if (/^\(?[A-F]\)\s/.test(line)) {
      options.push(...parseInlineOptions(line));
      continue;
    }
    const dotted = /^([A-F])\.\s+(.+)$/.exec(line);
    if (dotted) {
      options.push({ key: dotted[1] as string, text: (dotted[2] as string).trim() });
      continue;
    }
    const recommendedLine = /^Recommend(?:ed|ation)?\s*:\s*(.+)$/i.exec(line);
    if (recommendedLine) {
      recommendation = (recommendedLine[1] as string).trim();
      continue;
    }
    const fallback = /^(?:If (?:no|nobody|no one) answers?|If unanswered|Default)\s*:\s*(.+)$/i.exec(line);
    if (fallback) {
      ifUnanswered = (fallback[1] as string).trim();
      continue;
    }
    if (options.length === 0 && !isPhrasedAsQuestion(question)) question = `${question} ${line}`;
  }
  if (recommendation) {
    const matched = matchOption(options, recommendation);
    recommended = matched?.key;
    reason = matched ? matched.rest || undefined : recommendation;
  }
  question = question.trim();
  if (options.length === 0 && !isPhrasedAsQuestion(question)) return { note: [question, ...rest].join(" ") };
  return { decision: { question, options, recommended, reason, ifUnanswered } };
}

/** One line for questions.md: the question, its options and the recommendation. */
export function askLine(ask: DecisionAsk): string {
  const parts = [ask.question];
  if (ask.options.length > 0) parts.push(`Options: ${ask.options.map((option) => `${option.key}) ${option.text}`).join("; ")}.`);
  if (ask.recommended) parts.push(`Recommended: ${ask.recommended}${ask.reason ? `, because ${ask.reason.replace(/^because\s+/i, "")}` : ""}.`);
  return parts.join(" ");
}

export function optionText(ask: DecisionAsk, key: string | undefined): string | undefined {
  const option = key ? ask.options.find((item) => item.key === key) : undefined;
  return option ? `${option.key}) ${option.text}` : undefined;
}

/** An answer that is just an option letter ("b", "B)", "option B") picks that option. */
export function pickOption(ask: DecisionAsk, answer: string): { key: string; text: string } | undefined {
  const match = /^(?:option\s+)?\(?([A-Fa-f])\)?\.?$/i.exec(answer.trim());
  const key = match?.[1]?.toUpperCase();
  return ask.options.find((option) => option.key === key);
}
