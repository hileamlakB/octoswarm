/** Splits the minimal markdown the dashboard renders into blocks; `Markdown` turns them into elements. */

export type MarkdownBlock =
  | { kind: "code"; body: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; label?: string; lines: string[] };

/** A short "Planner notes:" style lead-in, rendered as a label on its own line. */
const LABEL = /^([A-Z][A-Za-z ]{2,28}):\s+/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|[\s:|-]+\|\s*$/;
const LIST_ITEM = /^\s*(?:[-*]|\d+\.)\s+/;
const BLOCK_START = /^(#{1,4}\s|```|\s*(?:[-*]|\d+\.)\s|\s*\|)/;

function tableCells(line: string): string[] {
  return line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((cell) => cell.trim());
}

/** `chat`: a message someone wrote, so lead-ins are not turned into labels. */
export function markdownBlocks(text: string, chat = false): MarkdownBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).startsWith("```")) body.push(lines[i++] as string);
      i++;
      blocks.push({ kind: "code", body: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] as string).length, text: heading[2] as string });
      i++;
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      const header = tableCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i] as string)) rows.push(tableCells(lines[i++] as string));
      blocks.push({ kind: "table", header, rows });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && LIST_ITEM.test(lines[i] as string)) items.push((lines[i++] as string).replace(LIST_ITEM, ""));
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    // This line matched no block above, so it always belongs to the paragraph. Taking it first keeps
    // lines such as a cut-off table row ("| a | b") from stalling the loop.
    const paragraph: string[] = [line];
    i++;
    while (i < lines.length && (lines[i] as string).trim() && !BLOCK_START.test(lines[i] as string)) paragraph.push(lines[i++] as string);
    const label = chat ? null : LABEL.exec(paragraph[0] as string);
    if (label) paragraph[0] = (paragraph[0] as string).slice(label[0].length);
    blocks.push(label ? { kind: "paragraph", label: label[1] as string, lines: paragraph } : { kind: "paragraph", lines: paragraph });
  }
  return blocks;
}
