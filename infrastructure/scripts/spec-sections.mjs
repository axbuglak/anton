// Shared by split-spec.mjs and check-docs.mjs: how SPECIFICATION.md maps onto docs/NN_*.md.

export const PREAMBLE_FILE = "docs/00_README.md";

// The spec's own documentation map lists each file, for example:
//   - `docs/11_VOICE_MODE.md` — speech input and animated visual assistant
const DOC_MAP_ENTRY = /^- `(docs\/(\d{2})_[A-Z0-9_]+\.md)` — /;
const SECTION_HEADING = /^# (\d+)\. /;

/** Reads the file name of each numbered section from the spec's documentation map. */
export function parseDocumentationMap(specText) {
  const fileBySection = new Map();
  for (const line of specText.split("\n")) {
    const entry = DOC_MAP_ENTRY.exec(line);
    if (entry) {
      fileBySection.set(Number(entry[2]), entry[1]);
    }
  }
  return fileBySection;
}

/**
 * Cuts the spec into the preamble (everything before section 1) and one chunk per top-level
 * numbered heading. Each chunk keeps its own trailing lines, so joining all chunks in order gives
 * back the original text exactly.
 */
export function splitSpec(specText) {
  const lines = specText.split("\n");
  const headings = [];
  lines.forEach((line, index) => {
    const match = SECTION_HEADING.exec(line);
    if (match) {
      headings.push({ number: Number(match[1]), index });
    }
  });
  if (headings.length === 0) {
    throw new Error("No numbered top-level headings found in the specification.");
  }

  const firstHeadingIndex = headings[0].index;
  const preamble = lines.slice(0, firstHeadingIndex).join("\n") + "\n";
  const sections = headings.map((heading, position) => {
    const end = headings[position + 1]?.index ?? lines.length;
    const isLast = position === headings.length - 1;
    // Only the last chunk can end the file, so only it keeps the original final line as is.
    const body = lines.slice(heading.index, end).join("\n");
    return { number: heading.number, text: isLast ? body : body + "\n" };
  });
  return { preamble, sections };
}
