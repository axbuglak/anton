// Fails on broken relative Markdown links and on a docs/ set that does not match the spec.
// Run with: pnpm docs:check
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PREAMBLE_FILE, parseDocumentationMap, splitSpec } from "./spec-sections.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const problems = [];

function problem(message) {
  problems.push(message);
}

function markdownFilesUnder(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = resolve(directory, name);
    if (statSync(path).isDirectory()) {
      return markdownFilesUnder(path);
    }
    return path.endsWith(".md") ? [path] : [];
  });
}

// Inline links only: [text](target). The checker ignores code fences, because documentation
// shows example links there that are not meant to resolve.
function linkTargets(markdown) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, "");
  return [...withoutFences.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
}

function isExternal(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#");
}

function checkLinks(file) {
  for (const target of linkTargets(readFileSync(file, "utf8"))) {
    if (isExternal(target)) {
      continue;
    }
    const pathPart = target.split("#")[0];
    if (!pathPart) {
      continue;
    }
    if (!existsSync(resolve(dirname(file), pathPart))) {
      problem(`${relative(repoRoot, file)}: broken link to ${target}`);
    }
  }
}

function checkSplitMatchesSpec() {
  const specText = readFileSync(resolve(repoRoot, "SPECIFICATION.md"), "utf8");
  const archiveNote = /^> \*\*Archived\.\*\*[^\n]*\n\n/.exec(specText);
  const content = archiveNote ? specText.slice(archiveNote[0].length) : specText;
  const fileBySection = parseDocumentationMap(content);
  const { sections } = splitSpec(content);

  const expected = [PREAMBLE_FILE, ...sections.map((section) => fileBySection.get(section.number))];
  const rebuilt = [];
  for (const path of expected) {
    const absolute = path ? resolve(repoRoot, path) : "";
    if (!path || !existsSync(absolute)) {
      problem(`missing docs file for the specification: ${String(path)}`);
      continue;
    }
    rebuilt.push(readFileSync(absolute, "utf8"));
  }
  if (rebuilt.length === expected.length && rebuilt.join("") !== content) {
    problem("docs/00_README.md and docs/01..20 do not rebuild SPECIFICATION.md exactly");
  }

  const numbered = readdirSync(resolve(repoRoot, "docs")).filter((name) =>
    /^\d{2}_.+\.md$/.test(name),
  );
  const unexpected = numbered.filter((name) => !expected.includes(`docs/${name}`));
  for (const name of unexpected) {
    problem(`docs/${name} is not in the specification's documentation map`);
  }
}

function checkAdrBootstrap() {
  if (!existsSync(resolve(repoRoot, "docs/adr/0000-template.md"))) {
    problem("docs/adr/0000-template.md is missing");
  }
  if (!existsSync(resolve(repoRoot, "docs/adr/README.md"))) {
    problem("docs/adr/README.md (the ADR index) is missing");
    return;
  }
  const index = readFileSync(resolve(repoRoot, "docs/adr/README.md"), "utf8");
  const adrFiles = readdirSync(resolve(repoRoot, "docs/adr")).filter((name) =>
    /^\d{4}-.+\.md$/.test(name),
  );
  for (const name of adrFiles) {
    if (name !== "0000-template.md" && !index.includes(`(${name})`)) {
      problem(`docs/adr/README.md does not list ${name}`);
    }
  }
}

checkSplitMatchesSpec();
checkAdrBootstrap();
for (const file of [
  ...markdownFilesUnder(resolve(repoRoot, "docs")),
  resolve(repoRoot, "README.md"),
]) {
  checkLinks(file);
}

if (problems.length > 0) {
  console.error(`${String(problems.length)} documentation problem(s):`);
  for (const message of problems) {
    console.error(`  - ${message}`);
  }
  process.exit(1);
}
console.log("Docs OK: split matches the spec, ADR bootstrap present, no broken relative links.");
