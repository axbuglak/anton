// Generates a synthetic vault for the host benchmark (P10-05). The same fixed-seed approach as
// apps/server/src/cli/memory-benchmark.ts, so notes are comparable across machines. Never reads
// a real vault.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FOLDERS = 50;
const SECTIONS_PER_NOTE = 4;
export const QUERIES = ["garten", "привіт", "tomatoes", "straße planung", "проєкт", "unlikelyterm"];
const WORDS = [
  ..."garten haus straße mädchen über planung projekt wetter küche buch".split(" "),
  ..."привіт київ проєкт нотатка їжак школа місто річка книга погода".split(" "),
  ..."привет заметка ёлка река город погода книга проект".split(" "),
  ..."tomatoes garden project meeting notes weather kitchen book plan idea".split(" "),
];

function createRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

const sentence = (random, words) =>
  Array.from({ length: words }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");

function noteText(random, index) {
  const sections = Array.from(
    { length: SECTIONS_PER_NOTE },
    (_, section) => `## Section ${section}\n\n${sentence(random, 60)}.\n\n${sentence(random, 40)}.`,
  );
  return `---\ntags: [bench, t${index % 20}]\n---\n# Note ${index} ${sentence(random, 3)}\n\n${sections.join("\n\n")}\n`;
}

/** Writes `noteCount` notes under `vaultPath` and returns the character total. */
export function generateVault(vaultPath, noteCount) {
  const random = createRandom(42);
  let totalChars = 0;
  for (let index = 0; index < noteCount; index += 1) {
    const folder = join(vaultPath, `folder-${index % FOLDERS}`);
    if (index < FOLDERS) mkdirSync(folder, { recursive: true });
    const text = noteText(random, index);
    totalChars += text.length;
    writeFileSync(join(folder, `note-${index}.md`), text);
  }
  return totalChars;
}
