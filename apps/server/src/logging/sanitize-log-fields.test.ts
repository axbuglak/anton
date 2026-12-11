import { describe, expect, it } from "vitest";
import { REDACTED } from "./redaction.js";
import { CIRCULAR, sanitizeLogFields, TRUNCATED } from "./sanitize-log-fields.js";

const FAKE_SECRET = "fake-secret-value-do-not-leak";
const NO_SECRETS = { secretValues: [] };

function sanitize(fields: unknown, secretValues: string[] = []): unknown {
  return sanitizeLogFields(fields, { secretValues });
}

describe("sanitizeLogFields", () => {
  describe("sensitive keys", () => {
    it.each(["apiKey", "api_key", "API_KEY", "Api-Key", "Authorization", "COOKIE", "Set-Cookie"])(
      "redacts %s whatever its casing",
      (key) => {
        expect(sanitize({ [key]: FAKE_SECRET, kept: "yes" })).toEqual({
          [key]: REDACTED,
          kept: "yes",
        });
      },
    );

    it("redacts at any depth up to the limit", () => {
      const nested = { a: { b: { c: { d: { e: { apiKey: FAKE_SECRET } } } } } };

      expect(JSON.stringify(sanitize(nested))).not.toContain(FAKE_SECRET);
    });

    it("redacts inside arrays", () => {
      expect(JSON.stringify(sanitize({ items: [{ token: FAKE_SECRET }] }))).not.toContain(
        FAKE_SECRET,
      );
    });

    it("keeps keys that only contain a sensitive word", () => {
      expect(sanitize({ tokenCount: 5, passwordPolicy: "strict" })).toEqual({
        tokenCount: 5,
        passwordPolicy: "strict",
      });
    });

    it.each(["prompt", "noteBody", "emailBody"])("redacts the body field %s", (key) => {
      expect(sanitize({ [key]: "private text" })).toEqual({ [key]: REDACTED });
    });
  });

  describe("secret values inside strings", () => {
    it("masks a known secret in a plain string", () => {
      expect(sanitize({ note: `connect with ${FAKE_SECRET} now` }, [FAKE_SECRET])).toEqual({
        note: `connect with ${REDACTED} now`,
      });
    });

    it("masks every occurrence", () => {
      const result = sanitize({ text: `${FAKE_SECRET} and ${FAKE_SECRET}` }, [FAKE_SECRET]);

      expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
    });

    it("masks a secret in an error message, stack and cause", () => {
      const error = new Error(`password=${FAKE_SECRET}`, {
        cause: new Error(`inner ${FAKE_SECRET}`),
      });

      const result = sanitize({ err: error }, [FAKE_SECRET]);

      expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
      expect(result).toMatchObject({ err: { type: "Error", message: `password=${REDACTED}` } });
    });

    it("ignores very short secrets, which would mask ordinary text", () => {
      expect(sanitize({ text: "an apple a day" }, ["a"])).toEqual({ text: "an apple a day" });
    });
  });

  describe("limits", () => {
    it("cuts a subtree past the depth limit instead of writing it", () => {
      let deep: Record<string, unknown> = { leaf: FAKE_SECRET };
      for (let level = 0; level < 20; level += 1) {
        deep = { next: deep };
      }

      const text = JSON.stringify(sanitize(deep));

      expect(text).toContain(TRUNCATED);
      expect(text).not.toContain(FAKE_SECRET);
    });

    it("handles circular references", () => {
      const loop: Record<string, unknown> = { name: "loop" };
      loop["self"] = loop;

      expect(sanitize(loop)).toEqual({ name: "loop", self: CIRCULAR });
    });

    it("shortens very long strings", () => {
      const result = sanitize({ text: "x".repeat(10_000) }) as { text: string };

      expect(result.text.length).toBeLessThan(2_100);
    });

    it("limits the number of array items", () => {
      const result = sanitize({ items: Array.from({ length: 500 }, (_, index) => index) }) as {
        items: number[];
      };

      expect(result.items).toHaveLength(50);
    });
  });

  it("does not change the input", () => {
    const input = { apiKey: FAKE_SECRET, nested: { token: FAKE_SECRET } };

    sanitizeLogFields(input, NO_SECRETS);

    expect(input).toEqual({ apiKey: FAKE_SECRET, nested: { token: FAKE_SECRET } });
  });

  it("passes primitives and null through", () => {
    expect(sanitize({ count: 3, ok: true, nothing: null })).toEqual({
      count: 3,
      ok: true,
      nothing: null,
    });
  });
});

describe("masking before truncating (P10-03)", () => {
  it("masks a secret that straddles the 2000-character cut instead of leaving its prefix", () => {
    const secret = "straddling-SECRET-value-0123456789";
    const text = `${"a".repeat(1990)}${secret}${"b".repeat(50)}`;
    const out = JSON.stringify(sanitize({ note: text }, [secret]));
    expect(out).not.toContain("straddling");
    expect(out).toContain(REDACTED);
  });
});
