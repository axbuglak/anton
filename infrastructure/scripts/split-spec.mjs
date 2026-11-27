// One-off tool, kept so the split can be reproduced and checked: node split-spec.mjs [--verify]
// Writes docs/00_README.md and docs/01_*.md ... docs/20_*.md from SPECIFICATION.md, unchanged.
// With --verify it writes nothing and fails if the files on disk do not rebuild the spec.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PREAMBLE_FILE, parseDocumentationMap, splitSpec } from "./spec-sections.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const specPath = resolve(repoRoot, "SPECIFICATION.md");
const isVerifyOnly = process.argv.includes("--verify");

// After the split, SPECIFICATION.md gets this note on its first line. It is not part of the content.
const ARCHIVE_NOTE_PREFIX = "> **Archived.**";

function readSpecWithoutArchiveNote() {
  const text = readFileSync(specPath, "utf8");
  if (!text.startsWith(ARCHIVE_NOTE_PREFIX)) {
    return text;
  }
  const afterNote = text.indexOf("\n\n");
  return text.slice(afterNote + 2);
}

function plannedFiles(specText) {
  const fileBySection = parseDocumentationMap(specText);
  const { preamble, sections } = splitSpec(specText);

  const files = [{ path: PREAMBLE_FILE, text: preamble }];
  for (const section of sections) {
    const path = fileBySection.get(section.number);
    if (!path) {
      throw new Error(`Section ${String(section.number)} has no entry in the documentation map.`);
    }
    files.push({ path, text: section.text });
  }
  if (fileBySection.size !== sections.length) {
    throw new Error(
      `Documentation map lists ${String(fileBySection.size)} files, spec has ${String(sections.length)} sections.`,
    );
  }
  return files;
}

const specText = readSpecWithoutArchiveNote();
const files = plannedFiles(specText);

if (isVerifyOnly) {
  const rebuilt = files.map((file) => readFileSync(resolve(repoRoot, file.path), "utf8")).join("");
  if (rebuilt !== specText) {
    console.error("The docs/NN_*.md files do not rebuild SPECIFICATION.md exactly.");
    process.exit(1);
  }
  console.log(`OK: ${String(files.length)} files rebuild the specification byte for byte.`);
} else {
  mkdirSync(resolve(repoRoot, "docs"), { recursive: true });
  for (const file of files) {
    writeFileSync(resolve(repoRoot, file.path), file.text);
  }
  console.log(`Wrote ${String(files.length)} files.`);
}
