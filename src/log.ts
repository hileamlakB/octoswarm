/**
 * Structured logger. Writes `level msg key=value` lines to stderr (JSON lines when
 * OCTOSWARM_LOG_FORMAT=json) so stdout stays free for command output.
 */
type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, string | number | boolean | undefined | null>;

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const configured = process.env.OCTOSWARM_LOG_LEVEL as Level | undefined;
  return LEVEL_ORDER[configured ?? "info"] ?? LEVEL_ORDER.info;
}

function formatValue(value: string | number | boolean): string {
  const text = String(value);
  return /[\s="]/.test(text) ? JSON.stringify(text) : text;
}

function write(level: Level, msg: string, fields: Fields = {}): void {
  if (LEVEL_ORDER[level] < threshold()) return;
  const ts = new Date().toISOString();
  if (process.env.OCTOSWARM_LOG_FORMAT === "json") {
    process.stderr.write(`${JSON.stringify({ ts, level, msg, ...fields })}\n`);
    return;
  }
  const pairs = Object.entries(fields)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined && entry[1] !== null)
    .map(([key, value]) => `${key}=${formatValue(value)}`)
    .join(" ");
  process.stderr.write(`${ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)} ${msg}${pairs ? ` ${pairs}` : ""}\n`);
}

export const logger = {
  debug: (msg: string, fields?: Fields) => write("debug", msg, fields),
  info: (msg: string, fields?: Fields) => write("info", msg, fields),
  warn: (msg: string, fields?: Fields) => write("warn", msg, fields),
  error: (msg: string, fields?: Fields) => write("error", msg, fields),
};
