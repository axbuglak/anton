import { type ReactElement, type ReactNode, memo, useMemo } from "react";
import { visibleDestination } from "./link-destination.js";
import { parseMarkdown } from "./parse-blocks.js";
import type { Block, Inline } from "./types.js";

export interface MarkdownProps {
  readonly text: string;
}

/**
 * Renders untrusted model text as React elements built from the typed AST. There is no HTML
 * string anywhere on this path, and only the tags and attributes below can ever be produced.
 */
export function Markdown({ text }: MarkdownProps): ReactElement {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="markdown">
      {blocks.map((block, index) => (
        // Index keys are right here: blocks only grow at the tail while streaming.
        <BlockView key={index} block={block} />
      ))}
    </div>
  );
}

// Rel values that keep the opened page from reaching back or leaking the referrer.
const LINK_REL = "noopener noreferrer nofollow";

/** Streaming appends to the last block only, so earlier blocks compare equal and skip rendering. */
const BlockView = memo(
  function BlockView({ block }: { readonly block: Block }): ReactElement {
    return renderBlock(block);
  },
  (previous, next) => areBlocksEqual(previous.block, next.block),
);

function areBlocksEqual(a: Block, b: Block): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function renderBlock(block: Block): ReactElement {
  switch (block.type) {
    case "paragraph":
      return <p>{renderInlines(block.children)}</p>;
    case "heading":
      return renderHeading(block.level, block.children);
    case "code":
      return renderCodeBlock(block);
    case "blockquote":
      return <blockquote>{renderBlocks(block.children)}</blockquote>;
    case "list":
      return renderList(block);
    case "hr":
      return <hr />;
    case "plain":
      return <pre className="plain-text">{block.text}</pre>;
  }
}

function renderBlocks(blocks: readonly Block[]): ReactNode {
  return blocks.map((block, index) => <BlockView key={index} block={block} />);
}

function renderHeading(level: 3 | 4 | 5 | 6, children: readonly Inline[]): ReactElement {
  const content = renderInlines(children);
  switch (level) {
    case 3:
      return <h3>{content}</h3>;
    case 4:
      return <h4>{content}</h4>;
    case 5:
      return <h5>{content}</h5>;
    case 6:
      return <h6>{content}</h6>;
  }
}

function renderCodeBlock(block: Extract<Block, { type: "code" }>): ReactElement {
  return (
    <pre tabIndex={0} aria-label="Code block" className="code-block">
      <code data-language={block.language ?? undefined}>{block.text}</code>
    </pre>
  );
}

function renderList(block: Extract<Block, { type: "list" }>): ReactElement {
  const items = block.items.map((item, index) => <li key={index}>{renderBlocks(item)}</li>);
  return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
}

function renderInlines(inlines: readonly Inline[]): ReactNode {
  return inlines.map((inline, index) => renderInline(inline, index));
}

function renderInline(inline: Inline, key: number): ReactElement | string {
  switch (inline.type) {
    case "text":
      return inline.text;
    case "br":
      return <br key={key} />;
    case "code":
      return <code key={key}>{inline.text}</code>;
    case "strong":
      return <strong key={key}>{renderInlines(inline.children)}</strong>;
    case "em":
      return <em key={key}>{renderInlines(inline.children)}</em>;
    case "link":
      return renderLink(inline, key);
  }
}

// The label is model text and can name another site, so the real destination is part of the
// same anchor: a reader cannot see the label without also seeing where it goes.
function renderLink(link: Extract<Inline, { type: "link" }>, key: number): ReactElement {
  const destination = visibleDestination(link.children, link.href);
  return (
    <a
      key={key}
      href={link.href}
      title={link.href}
      target="_blank"
      rel={LINK_REL}
      referrerPolicy="no-referrer"
    >
      {renderInlines(link.children)}
      {destination !== null && ` (${destination})`}
    </a>
  );
}
