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

/** Origin and path only: a query or userinfo has no place in a stored sample. */
function withoutSecretsInUrl(value) {
  const url = URL.parse(value);
  return url === null ? "(unparsable URL)" : `${url.origin}${url.pathname}`;
}

/**
 * Writes each stage as two redacted files: `NN-name.json` (request and response metadata) and
 * `NN-name.body.txt` (the raw response body). Files are private to the user, and a file that still
 * contains the key is never written.
 */
export function createRecorder({ directory, redactor, filePrefix = "" }) {
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

  function writeSafely(fileName, content) {
    const redacted = redactor.text(content);
    redactor.assertClean(redacted);
    writeFileSync(join(directory, fileName), redacted, { mode: PRIVATE_FILE_MODE });
  }

  return {
    directory,

    recordStage({ sequence, name, request, response }) {
      const stem = `${filePrefix}${String(sequence).padStart(2, "0")}-${slug(name)}`;
      const metadata = {
        request: {
          method: request.method,
          url: withoutSecretsInUrl(request.url),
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
          aborted: response.aborted,
        },
      };
      writeSafely(`${stem}.json`, JSON.stringify(metadata, null, 2));
      writeSafely(`${stem}.body.txt`, response.text ?? "");
      return stem;
    },

    writeSummary(markdown) {
      writeSafely("summary.md", markdown);
    },

    /** For reports other than the main summary, such as `extras-summary.md`. */
    writeText(fileName, content) {
      writeSafely(fileName, content);
    },
  };
}
