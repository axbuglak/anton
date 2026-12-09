import {
  MAX_BODY_CHARS,
  MAX_NOTE_TAGS,
  MAX_TAG_CHARS,
  MAX_TITLE_CHARS,
  VaultError,
  buildNoteContent,
  isValidTag,
} from "@anton/integration-obsidian";
import type { CreateFileRequest, VaultErrorCode } from "@anton/integration-obsidian";
import type { JsonValue } from "@anton/domain";
import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";
import type { CreatedNote } from "../memory/memory-service.js";

export const OBSIDIAN_CREATE_TOOL_ID = "obsidian.create";
export const OBSIDIAN_CREATE_MAX_FOLDER_LENGTH = 200;
const CREATE_TIMEOUT_MS = 10_000;
/** Notes one run may create. A counter per run id, held in memory: a restart starts a new run anyway. */
export const OBSIDIAN_CREATE_MAX_PER_RUN = 5;
const MAX_TRACKED_RUNS = 200;
const CREATE_KEYWORDS = [
  "save",
  "create",
  "write",
  "note",
  "remember",
  "obsidian",
  "speichere",
  "notiz",
  "erstelle",
  "сохрани",
  "создай",
  "заметка",
  "заметку",
  "збережи",
  "створи",
  "нотатку",
] as const;

/** The part of the memory service this tool needs. It never sees `fs`, only this. */
export interface NoteCreator {
  createNote(request: CreateFileRequest): Promise<CreatedNote>;
}

type CreateErrorCode =
  | "invalid_folder"
  | "folder_not_allowed"
  | "too_large"
  | "no_free_name"
  | "invalid_content"
  | "create_limit_reached"
  | "unavailable";

// Fixed text: never the folder, the title, an OS message or an absolute path.
const CREATE_ERROR_MESSAGES: Record<CreateErrorCode, string> = {
  invalid_folder: "The folder is not a valid vault-relative path such as Anton/Inbox.",
  folder_not_allowed:
    "Notes can only be created in the folders the user allowed for Anton. Nothing was written.",
  too_large:
    "The note is larger than the allowed size (128 KiB of UTF-8 bytes, so text with many multi-byte characters reaches it earlier). Nothing was written.",
  invalid_content: "A tag or the note content is not valid. Nothing was written.",
  create_limit_reached:
    "This run already created the maximum number of notes. Nothing was written.",
  no_free_name: "No free file name was found for this title. Nothing was written.",
  unavailable: "The note could not be created right now. Nothing was written.",
};

const VAULT_TO_CREATE_ERROR: Record<VaultErrorCode, CreateErrorCode> = {
  invalid_path: "invalid_folder",
  path_escapes_vault: "folder_not_allowed",
  not_readable: "folder_not_allowed",
  not_writable: "folder_not_allowed",
  not_a_note: "folder_not_allowed",
  not_found: "unavailable",
  too_large: "too_large",
  too_many_notes: "unavailable",
  too_deep: "unavailable",
  name_unavailable: "no_free_name",
  invalid_content: "invalid_content",
  vault_unavailable: "unavailable",
  io_error: "unavailable",
};

function errorResult(code: CreateErrorCode): JsonValue {
  return { status: "error", code, message: CREATE_ERROR_MESSAGES[code] };
}

/**
 * Creates one NEW note in an allowed folder (ADR-0033). Medium risk, needs `files.write`. A thin
 * wrapper: the folder goes to the vault unchanged and the vault decides where writing is allowed,
 * sanitizes the title into a file name and never overwrites. The title, body and tags come from
 * the model and are untrusted: the note template keeps them out of the frontmatter. The result
 * holds the vault-relative path only.
 */
export function createObsidianCreateTool(notes: NoteCreator): DefinedTool {
  // Insertion-ordered, oldest run forgotten first, so the map cannot grow without bound.
  const createdPerRun = new Map<string, number>();
  return defineTool({
    id: OBSIDIAN_CREATE_TOOL_ID,
    description:
      "Save a NEW Markdown note in the user's Obsidian vault, in an allowed Anton folder. Never overwrites or edits an existing note: a taken title gets a numeric suffix. Returns the vault-relative path created. Only use it when the user asked to save something.",
    input: z.strictObject({
      folder: z
        .string()
        .min(1)
        .max(OBSIDIAN_CREATE_MAX_FOLDER_LENGTH)
        .describe("Vault-relative folder inside Anton/, such as Anton/Inbox."),
      title: z.string().min(1).max(MAX_TITLE_CHARS).describe("Note title. Becomes the file name."),
      body: z.string().max(MAX_BODY_CHARS).describe("Note text in Markdown."),
      tags: z
        .array(
          z
            .string()
            .max(MAX_TAG_CHARS)
            .refine(isValidTag, { error: "A tag is letters, digits, _ - or /, without #." }),
        )
        .max(MAX_NOTE_TAGS)
        .optional()
        .describe("Optional tags without the leading #."),
    }),
    risk: "medium",
    permissions: ["files.write"],
    timeoutMs: CREATE_TIMEOUT_MS,
    category: "obsidian",
    keywords: CREATE_KEYWORDS,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      // Counted before the write, so a failing or racing call cannot slip past the cap.
      const used = createdPerRun.get(context.runId) ?? 0;
      if (used >= OBSIDIAN_CREATE_MAX_PER_RUN) return errorResult("create_limit_reached");
      createdPerRun.set(context.runId, used + 1);
      if (createdPerRun.size > MAX_TRACKED_RUNS) {
        const oldest = createdPerRun.keys().next().value;
        if (oldest !== undefined) createdPerRun.delete(oldest);
      }
      let created: CreatedNote;
      try {
        const content = buildNoteContent({
          title: input.title,
          body: input.body,
          createdAt: context.clock.now().toISOString(),
          sourceConversation: context.conversationId,
          ...(input.tags === undefined ? {} : { tags: input.tags }),
        });
        created = await notes.createNote({ folder: input.folder, title: input.title, content });
      } catch (error) {
        if (error instanceof VaultError) return errorResult(VAULT_TO_CREATE_ERROR[error.code]);
        throw error;
      }
      return {
        status: "ok",
        path: created.path,
        suffixAdded: created.suffixAdded,
        indexed: created.indexed,
      };
    },
  });
}
