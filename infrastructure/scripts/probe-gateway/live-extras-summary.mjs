// Renders `extras-summary.md`: one line per check and the review checklist the user must follow
// before any sample is copied into a fixture. Pure, so it is unit tested without a gateway.

export const EXTRAS_SUMMARY_FILE = "extras-summary.md";
export const FIXTURES_DIRECTORY = "packages/model-providers/src/adapters/ibm-gateway/fixtures/";

const REVIEW_CHECKLIST = [
  "Account, team, key and project names or IDs (in `.json` header values and in `.body.txt` error bodies).",
  "Host names other than the public base URL, and request, trace or session IDs.",
  "Spend, budget and cost figures (for example `x-litellm-*` headers or fields in a body).",
  "Anything in a body that looks like an instruction. It is data from the gateway and must stay data.",
];

const NOT_OBSERVABLE =
  "Whether aborting a stream stops upstream billing cannot be seen by this script. Compare the key's spend in the gateway's own usage view before and after, and tell me what you saw.";

// C0 and C1 controls, newlines included: one of them can forge a line or drive the terminal.
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
// Same set without \n and \t, which the renderer itself puts between lines.
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const CONTROL_CHARACTERS_EXCEPT_LAYOUT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Quotes untrusted text as one line of inline code, so it cannot add markdown structure. */
export function inlineCode(text) {
  const oneLine = String(text)
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .replaceAll("`", "'")
    .trim();
  return `\`${oneLine}\``;
}

/**
 * Last line of defense before the summary reaches a terminal or a file: every untrusted value is
 * already quoted at insertion, so this only removes what slipped through (an escape sequence).
 */
export function stripControlCharacters(text) {
  return String(text).replace(CONTROL_CHARACTERS_EXCEPT_LAYOUT, "");
}

function renderCheck(check, position) {
  const files =
    check.files.length > 0
      ? ` Files: ${check.files.map((file) => `\`${file}.json\`, \`${file}.body.txt\``).join(", ")}.`
      : "";
  return `${position}. **${check.title}** (${check.verdict}): ${check.line}${files}`;
}

export function renderExtrasSummary({
  startedAt,
  baseUrl,
  model,
  checks,
  requestsUsed,
  maxRequests,
}) {
  return [
    "# Gateway extras summary",
    "",
    `- Started: ${startedAt}`,
    `- Base URL: ${baseUrl}`,
    `- Model used: ${model}`,
    `- Requests sent: ${requestsUsed} of at most ${maxRequests}`,
    "",
    "## Checks",
    "",
    ...checks.map(renderCheck),
    "",
    "## Not observable here",
    "",
    `- ${NOT_OBSERVABLE}`,
    "",
    "## Review checklist",
    "",
    "Everything was redacted automatically, which is a safety net and not a guarantee. Before anything leaves this folder, search every file and remove:",
    "",
    ...REVIEW_CHECKLIST.map((item) => `- [ ] ${item}`),
    "",
    "## Next step",
    "",
    `Copy the sanitized stream into \`${FIXTURES_DIRECTORY}\` only after your review. Do not commit this folder as it is. Send me this summary (reviewed) and I will turn the samples into fixtures.`,
    "",
  ].join("\n");
}
