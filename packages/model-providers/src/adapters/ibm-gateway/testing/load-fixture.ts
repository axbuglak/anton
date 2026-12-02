import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

export interface GatewayFixture {
  readonly request: { readonly method: string; readonly path: string; readonly body?: unknown };
  readonly response: {
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  };
}

/** Loads a sanitized P1-03 fixture, such as `openai-text`. Test-only: excluded from the build. */
export function loadFixture(name: string): GatewayFixture {
  return JSON.parse(
    readFileSync(join(FIXTURE_DIRECTORY, `${name}.json`), "utf8"),
  ) as GatewayFixture;
}

const SSE_DATA_PREFIX = "data: ";
const SSE_DONE_PAYLOAD = "[DONE]";

/**
 * The JSON payloads of a captured event stream such as `openai-stream`, in order, without the
 * final `[DONE]` marker. Test-only: excluded from the build.
 */
export function loadSseFixtureChunks(name: string): Array<Record<string, unknown>> {
  const text = readFileSync(join(FIXTURE_DIRECTORY, `${name}.sse`), "utf8");
  return text
    .split("\n")
    .filter((line) => line.startsWith(SSE_DATA_PREFIX))
    .map((line) => line.slice(SSE_DATA_PREFIX.length))
    .filter((payload) => payload !== SSE_DONE_PAYLOAD)
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);
}

/** A response header of a fixture, or null, shaped like `Headers.get`. */
export function fixtureHeaders(fixture: GatewayFixture): { get(name: string): string | null } {
  const headers = fixture.response.headers ?? {};
  return { get: (name) => headers[name.toLowerCase()] ?? null };
}
