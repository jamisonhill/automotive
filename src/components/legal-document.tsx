import { Fragment } from "react";

/*
 * LegalDocument — renders the Terms / Privacy text as readable HTML.
 *
 * The source text (src/content/legal/*.ts) is written in a tiny subset of
 * Markdown, so rather than add a Markdown library this file hand-parses just
 * the four things those documents use:
 *
 *   # Title            → <h1>
 *   ## Section         → <h2>
 *   - bullet           → <ul><li> (a bullet may wrap onto indented lines)
 *   anything else      → <p>     (consecutive lines are one paragraph)
 *   **bold**           → <strong>, inside any of the above
 *
 * Anything else (links, numbered lists, tables, ...) is NOT supported and
 * would show up as plain text. If the documents ever need more, that is the
 * point to bring in a real Markdown renderer.
 *
 * Safety: the text is only ever turned into React text nodes and elements —
 * never injected as raw HTML — so nothing in it can run as script.
 */

type Block =
  | { kind: "title"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

/** Split the document into headings, paragraphs and lists. */
function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];

  // A blank line ends whatever paragraph or list was being collected.
  let paragraphLines: string[] = [];
  let listItems: string[] = [];

  function flush() {
    if (paragraphLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paragraphLines.join(" ") });
      paragraphLines = [];
    }
    if (listItems.length > 0) {
      blocks.push({ kind: "list", items: listItems });
      listItems = [];
    }
  }

  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.trim();

    if (line === "") {
      flush();
    } else if (line.startsWith("## ")) {
      flush();
      blocks.push({ kind: "heading", text: line.slice(3) });
    } else if (line.startsWith("# ")) {
      flush();
      blocks.push({ kind: "title", text: line.slice(2) });
    } else if (line.startsWith("- ")) {
      // A new bullet. Close any paragraph first, but keep the list going.
      if (paragraphLines.length > 0) flush();
      listItems.push(line.slice(2));
    } else if (listItems.length > 0) {
      // A wrapped continuation line of the current bullet.
      listItems[listItems.length - 1] += ` ${line}`;
    } else {
      paragraphLines.push(line);
    }
  }
  flush();

  return blocks;
}

/** Turn **bold** spans into <strong>; everything else stays plain text. */
function renderInline(text: string): React.ReactNode {
  // Splitting on a capture group keeps the bold pieces at the odd indexes:
  // "a **b** c" → ["a ", "b", " c"].
  return text.split(/\*\*(.+?)\*\*/g).map((piece, index) =>
    index % 2 === 1 ? (
      <strong key={index} className="font-semibold text-fg-primary">
        {piece}
      </strong>
    ) : (
      <Fragment key={index}>{piece}</Fragment>
    )
  );
}

export function LegalDocument({ markdown }: { markdown: string }) {
  const blocks = parseBlocks(markdown);

  return (
    <article className="space-y-4 text-sm leading-relaxed text-fg-secondary">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "title":
            return (
              <h1 key={index} className="text-2xl font-semibold text-fg-primary">
                {renderInline(block.text)}
              </h1>
            );
          case "heading":
            return (
              <h2
                key={index}
                className="pt-4 text-base font-semibold text-fg-primary"
              >
                {renderInline(block.text)}
              </h2>
            );
          case "list":
            return (
              <ul key={index} className="list-disc space-y-2 pl-5">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case "paragraph":
            return <p key={index}>{renderInline(block.text)}</p>;
        }
      })}
    </article>
  );
}
