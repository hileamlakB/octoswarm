import { Fragment, type ReactNode } from "react";
import { markdownBlocks, type MarkdownBlock } from "../lib/markdown";

/**
 * Minimal markdown renderer for briefs, handoffs, memory files and reports: headings, paragraphs,
 * bullet and numbered lists, fenced code, tables, inline code, bold and (given a renderer)
 * images. Produces React elements only, never raw HTML.
 */

/** Renders `![alt](src)`; without it an image shows as its alt text. */
export type ImageRenderer = (src: string, alt: string) => ReactNode;

function inline(text: string, image?: ImageRenderer): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    const token = match[0];
    if (token.startsWith("![")) {
      const [, alt = "", src = ""] = /^!\[([^\]]*)\]\(([^)\s]+)/.exec(token) ?? [];
      parts.push(<Fragment key={index}>{image ? image(src, alt) : alt}</Fragment>);
    } else parts.push(token.startsWith("`") ? <code key={index}>{token.slice(1, -1)}</code> : <strong key={index}>{token.slice(2, -2)}</strong>);
    last = index + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderBlock(block: MarkdownBlock, key: number, chat: boolean, image?: ImageRenderer): ReactNode {
  switch (block.kind) {
    case "code":
      return <pre key={key}>{block.body}</pre>;
    case "heading": {
      const Tag = (block.level <= 2 ? "h3" : "h4") as "h3" | "h4";
      return <Tag key={key}>{inline(block.text, image)}</Tag>;
    }
    case "table":
      return (
        <div className="md-table" key={key}>
          <table>
            <thead>
              <tr>{block.header.map((cell, index) => <th key={index}>{inline(cell, image)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>{row.map((cell, index) => <td key={index}>{inline(cell, image)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return <List key={key}>{block.items.map((item, index) => <li key={index}>{inline(item, image)}</li>)}</List>;
    }
    case "paragraph":
      return (
        <p key={key} className={block.label ? "md-labeled" : undefined}>
          {block.label && <strong className="md-label">{block.label}</strong>}
          {block.lines.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && (chat ? <br /> : " ")}
              {inline(part, image)}
            </Fragment>
          ))}
        </p>
      );
  }
}

/** `chat`: a message someone wrote, so line breaks are kept and lead-ins are not turned into labels. */
export function Markdown({ text, chat = false, image }: { text: string; chat?: boolean; image?: ImageRenderer }) {
  return <div className="markdown">{markdownBlocks(text, chat).map((block, index) => renderBlock(block, index, chat, image))}</div>;
}
