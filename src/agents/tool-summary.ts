import { clip } from "./adapter.js";

type ToolInput = Record<string, unknown>;

const PATH_KEYS = ["file_path", "path", "notebook_path", "filePath", "target_file"];

/** Files a tool call touches, from common input field names across harnesses. */
export function toolFiles(input: ToolInput): string[] {
  const files: string[] = [];
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value) files.push(value);
  }
  return files;
}

/** One-line human summary of a tool call input. */
export function summarizeToolInput(name: string, input: ToolInput): string {
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value) return value;
    }
    return undefined;
  };
  const lower = name.toLowerCase();
  if (lower === "bash" || lower === "shell") return clip(pick("command", "cmd") ?? "");
  if (lower === "agent" || lower === "task") return clip(pick("description", "prompt") ?? "");
  if (lower === "grep" || lower === "glob") return clip(pick("pattern", "globPattern", "query") ?? "");
  if (lower === "webfetch" || lower === "websearch") return clip(pick("url", "query") ?? "");
  if (lower === "todowrite" && Array.isArray(input.todos)) return `${input.todos.length} todos`;
  const path = pick(...PATH_KEYS);
  if (path) return clip(path);
  return clip(JSON.stringify(input));
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("\n");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}
