import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeRequestHeaders, shortenLongStrings } from "./redact.mjs";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function slug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Writes each stage as two redacted files: `NN-name.json` (request and response metadata) and
 * `NN-name.body.txt` (the raw response body). Files are private to the user, and a file that still
 * contains the key is never written.
 */
export function createRecorder({ directory, redactor }) {
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

  function writeSafely(fileName, content) {
    const redacted = redactor.text(content);
    redactor.assertClean(redacted);
    writeFileSync(join(directory, fileName), redacted, { mode: PRIVATE_FILE_MODE });
  }

  return {
    directory,

    recordStage({ sequence, name, request, response }) {
      const stem = `${String(sequence).padStart(2, "0")}-${slug(name)}`;
      const metadata = {
        request: {
          method: request.method,
          url: request.url,
          headers: describeRequestHeaders(request.headers, redactor),
          body: request.body === undefined ? undefined : shortenLongStrings(request.body),
        },
        response: {
          status: response.status,
          error: response.error,
          headers: redactor.responseHeaders(response.headers ?? {}),
          latencyMs: response.latencyMs,
          firstChunkMs: response.firstChunkMs,
          truncated: response.truncated,
        },
      };
      writeSafely(`${stem}.json`, JSON.stringify(metadata, null, 2));
      writeSafely(`${stem}.body.txt`, response.text ?? "");
    },

    writeSummary(markdown) {
      writeSafely("summary.md", markdown);
    },
  };
}
