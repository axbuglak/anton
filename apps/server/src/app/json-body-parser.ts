import type { FastifyInstance } from "fastify";

const JSON_CONTENT_TYPE = "application/json";
// Fastify's own defaults, spelled out: a prototype or constructor key in a body is an error.
const POISONING_ACTION = "error";

/**
 * Fastify rejects an empty JSON body, but clients that always send a JSON content type (a
 * `fetch` wrapper, for a POST without a payload) would then fail on routes with no body, such as
 * cancel. An empty body becomes `undefined` and each route decides whether it needs one. Every
 * other body goes through Fastify's own parser, so poisoning protection and the fixed
 * invalid-JSON error stay as they were.
 */
export function registerJsonBodyParser(app: FastifyInstance): void {
  const parseJson = app.getDefaultJsonParser(POISONING_ACTION, POISONING_ACTION);
  app.addContentTypeParser(JSON_CONTENT_TYPE, { parseAs: "string" }, (request, body, done) => {
    // `parseAs: "string"` always delivers a string. `toString` keeps the type honest.
    const text = body.toString();
    if (text === "") {
      done(null, undefined);
      return;
    }
    // The default parser reports through `done` and returns nothing at runtime.
    void parseJson(request, text, done);
  });
}
