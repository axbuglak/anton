import type {
  Frontmatter,
  FrontmatterScalar,
  FrontmatterValue,
  ParseWarning,
} from "./note-types.js";

// Frontmatter is untrusted input, so this is a deliberately small subset parser instead of a YAML
// library: no tags, anchors or aliases (so nothing can expand or execute), no nesting, no
// multi-document streams. Supported: top-level `key: value` with plain, quoted, number, boolean
// and null scalars, flow lists `[a, b]`, block lists (`- a`) and block scalars (`|`, `>`).
// Anything else produces a warning and the key is skipped.
export const MAX_FRONTMATTER_CHARS = 64 * 1024;
export const MAX_FRONTMATTER_KEYS = 200;
export const MAX_LIST_ITEMS = 500;
// Lines this long are skipped before any regex runs, which keeps matching linear in practice.
export const MAX_FRONTMATTER_LINE_CHARS = 1024;
const MAX_WARNINGS = 50;

const KEY_START_FORBIDDEN = new Set([
  "#",
  "[",
  "]",
  "{",
  "}",
  "&",
  "*",
  "!",
  "|",
  ">",
  "%",
  "@",
  "`",
  "-",
  ":",
]);
const UNSUPPORTED_START = /^[&*!%@`{]/;

export function parseYamlSubset(source: string): { data: Frontmatter; warnings: ParseWarning[] } {
  const data: Frontmatter = new Map();
  const warnings: ParseWarning[] = [];
  const lines = source.split(/\r?\n/).map((line, index) => {
    if (line.length <= MAX_FRONTMATTER_LINE_CHARS) return line;
    if (warnings.length < MAX_WARNINGS) {
      warnings.push({ code: "frontmatter_line_too_long", line: index + 1 });
    }
    return "";
  });
  let i = 0;

  const warn = (code: ParseWarning["code"], index: number) => {
    if (warnings.length < MAX_WARNINGS) warnings.push({ code, line: index + 1 });
  };
  const isBlank = (line: string) => line.trim() === "" || line.trimStart().startsWith("#");
  const indentOf = (line: string) => line.length - line.trimStart().length;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const match = indentOf(line) === 0 ? matchKeyLine(line) : null;
    if (!match) {
      warn("frontmatter_invalid", i);
      i += 1;
      continue;
    }
    if (data.size >= MAX_FRONTMATTER_KEYS) {
      warn("frontmatter_unsupported", i);
      break;
    }
    const key = unquoteKey(match[1]);
    const rest = match[2].trim();
    const keyLine = i;
    i += 1;

    // Lines that belong to this key: indented lines, or `- ` items at column 0.
    const block: string[] = [];
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (next.trim() === "" || indentOf(next) > 0 || /^-(\s|$)/.test(next)) {
        block.push(next);
        i += 1;
      } else {
        break;
      }
    }

    const value = readValue(rest, block);
    if (value === INVALID) warn("frontmatter_invalid", keyLine);
    else if (value === UNSUPPORTED) warn("frontmatter_unsupported", keyLine);
    else data.set(key, value);
  }
  return { data, warnings };
}

const INVALID = Symbol("invalid");
const UNSUPPORTED = Symbol("unsupported");
type ValueResult = FrontmatterValue | typeof INVALID | typeof UNSUPPORTED;

function readValue(rest: string, block: string[]): ValueResult {
  if (rest === "" || rest.startsWith("#")) return readBlock(block);
  if (block.some((l) => l.trim() !== "")) return INVALID;
  if (UNSUPPORTED_START.test(rest)) return UNSUPPORTED;
  if (rest.startsWith("|") || rest.startsWith(">")) return readBlockScalarHeader(rest);
  if (rest.startsWith("[")) return readFlowList(rest);
  return readScalar(rest);
}

function readBlockScalarHeader(header: string): ValueResult {
  // The body would be on following lines, which readValue rejected above as INVALID. An empty
  // block scalar is the only case that reaches here.
  return /^[|>][+-]?\s*(#.*)?$/.test(header) ? "" : INVALID;
}

function readBlock(block: string[]): ValueResult {
  const content = block.filter((l) => l.trim() !== "");
  if (content.length === 0) return null;
  const first = content[0]?.trimStart() ?? "";
  if (/^-(\s|$)/.test(first)) {
    const items: FrontmatterScalar[] = [];
    for (const l of content) {
      const m = /^\s*-(?:\s+(.*))?$/.exec(l);
      if (!m) return INVALID;
      const item = readScalar((m[1] ?? "").trim());
      if (typeof item === "symbol") return INVALID;
      items.push(item);
      if (items.length > MAX_LIST_ITEMS) return UNSUPPORTED;
    }
    return items;
  }
  return UNSUPPORTED; // nested mapping, block scalar body or something else we do not model
}

function readFlowList(text: string): ValueResult {
  const withoutComment = stripTrailingComment(text);
  if (!withoutComment.endsWith("]")) return INVALID;
  const inner = withoutComment.slice(1, -1);
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      parts.push(current);
      current = "";
    } else if (ch === "[" || ch === "{") {
      return UNSUPPORTED;
    } else {
      current += ch;
    }
  }
  if (quote) return INVALID;
  if (current.trim() !== "" || parts.length > 0) parts.push(current);
  if (parts.length > MAX_LIST_ITEMS) return UNSUPPORTED;
  const items: FrontmatterScalar[] = [];
  for (const part of parts) {
    const item = readScalar(part.trim());
    if (typeof item === "symbol") return INVALID;
    items.push(item);
  }
  return items;
}

function readScalar(raw: string): FrontmatterScalar | typeof INVALID | typeof UNSUPPORTED {
  if (raw === "") return null;
  if (UNSUPPORTED_START.test(raw)) return UNSUPPORTED;
  if (raw.startsWith('"')) return readDoubleQuoted(raw);
  if (raw.startsWith("'")) return readSingleQuoted(raw);
  const text = stripTrailingComment(raw);
  if (text === "~" || text === "null" || text === "Null" || text === "NULL") return null;
  if (/^(true|True|TRUE)$/.test(text)) return true;
  if (/^(false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return Number(text);
  return text;
}

function readDoubleQuoted(raw: string): string | typeof INVALID {
  let out = "";
  for (let k = 1; k < raw.length; k += 1) {
    const ch = raw[k] as string;
    if (ch === "\\") {
      const esc = raw[k + 1];
      if (esc === undefined) return INVALID;
      out += esc === "n" ? "\n" : esc === "t" ? "\t" : esc;
      k += 1;
    } else if (ch === '"') {
      return raw.slice(k + 1).trim() === "" ||
        raw
          .slice(k + 1)
          .trimStart()
          .startsWith("#")
        ? out
        : INVALID;
    } else {
      out += ch;
    }
  }
  return INVALID;
}

function readSingleQuoted(raw: string): string | typeof INVALID {
  let out = "";
  for (let k = 1; k < raw.length; k += 1) {
    const ch = raw[k] as string;
    if (ch !== "'") {
      out += ch;
    } else if (raw[k + 1] === "'") {
      out += "'";
      k += 1;
    } else {
      return raw.slice(k + 1).trim() === "" ||
        raw
          .slice(k + 1)
          .trimStart()
          .startsWith("#")
        ? out
        : INVALID;
    }
  }
  return INVALID;
}

function stripTrailingComment(text: string): string {
  const idx = text.search(/\s#/);
  return (idx === -1 ? text : text.slice(0, idx)).trim();
}

function unquoteKey(raw: string): string {
  const q = raw[0];
  return (q === '"' || q === "'") && raw.endsWith(q) ? raw.slice(1, -1) : raw.trim();
}

// Manual instead of a regex: keys are untrusted and a backtracking pattern on long runs of spaces
// is quadratic. Returns [key, rest] when the line is `key: rest` (the colon ends the line or is
// followed by a space or tab), else null.
function matchKeyLine(line: string): [string, string, string] | null {
  const first = line[0] ?? "";
  let colon: number;
  let rawKey: string;
  if (first === '"' || first === "'") {
    const close = line.indexOf(first, 1);
    if (close === -1) return null;
    rawKey = line.slice(0, close + 1);
    colon = close + 1;
    while (line[colon] === " " || line[colon] === "\t") colon += 1;
    if (line[colon] !== ":") return null;
  } else {
    if (first === "" || /\s/.test(first) || KEY_START_FORBIDDEN.has(first) || first === "'")
      return null;
    colon = line.indexOf(":");
    if (colon <= 0) return null;
    rawKey = line.slice(0, colon).trimEnd();
  }
  const after = line[colon + 1];
  if (after !== undefined && after !== " " && after !== "\t") return null;
  return [line, rawKey, line.slice(colon + 1)];
}
