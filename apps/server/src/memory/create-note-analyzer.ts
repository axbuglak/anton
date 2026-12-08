import { chunkNote, parseNote } from "@anton/integration-obsidian";
import type { NoteAnalyzer } from "@anton/memory";

/** Adapts the pure parser and chunker (ADR-0029) to the port `memory` defines. */
export function createNoteAnalyzer(): NoteAnalyzer {
  return {
    analyze(path, text) {
      const parsed = parseNote(text);
      const { chunks } = chunkNote(parsed, path);
      return {
        contentHash: parsed.contentHash,
        title: parsed.title,
        chunks: chunks.map((chunk) => ({
          id: chunk.id,
          headingPath: chunk.headingPathText,
          startOffset: chunk.start,
          endOffset: chunk.end,
          contentHash: chunk.contentHash,
          text: chunk.text,
        })),
      };
    },
  };
}
