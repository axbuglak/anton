/**
 * The manifest of the security gate (P5-07). Every Phase 5 gate criterion and every spec 18.2
 * bullet that applies before MCP (P6-03) and jobs (P7-03) maps to the test title that proves it.
 * `required-cases.security.test.ts` fails when a listed title disappears from its file, so
 * deleting or renaming a security test cannot go unnoticed. A new test file needs no entry, but
 * a removed or renamed case needs a deliberate edit here (and so a reviewer).
 */
export interface RequiredCase {
  /** The criterion this case proves. */
  readonly requirement: string;
  /** File in this directory. */
  readonly file: string;
  /** Text that must appear in the title of an `it(...)`/`it.each(...)` in that file. */
  readonly titleIncludes: string;
}

export const REQUIRED_CASES: readonly RequiredCase[] = [
  // Spec 18.2: path traversal against Obsidian, through tools and API.
  {
    requirement: "18.2 path traversal (read)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "model asks to read a %s path: refused",
  },
  {
    requirement: "18.2 path traversal (excluded folders, spellings)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "model reads excluded note %s under a different spelling",
  },
  {
    requirement: "18.2 path traversal (symlink)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "follows a symlink inside the vault to a file outside it",
  },
  {
    requirement: "18.2 path traversal (search)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "searches for text that lives only in excluded folders",
  },
  {
    requirement: "18.2 path traversal (create folder)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "model creates a note in %s: nothing is written",
  },
  {
    requirement: "18.2 path traversal (create title)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "whose TITLE is a traversal path",
  },
  {
    requirement: "18.2 path traversal (no overwrite)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "overwrites an existing note by reusing its title",
  },
  {
    requirement: "18.2 path traversal (HTTP API)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "client searches the memory route for excluded or outside content",
  },
  {
    requirement: "18.2 path traversal (HTTP API params)",
    file: "vault-paths.security.test.ts",
    titleIncludes: "client puts a path in the memory routes' parameters",
  },

  // Spec 18.2: invalid schema, disabled tool, missing permission.
  {
    requirement: "18.2 tool call with invalid schema",
    file: "tool-gate.security.test.ts",
    titleIncludes: "model sends a wrong-typed argument",
  },
  {
    requirement: "18.2 tool call with invalid schema (smuggled field)",
    file: "tool-gate.security.test.ts",
    titleIncludes: "adds an unexpected field to smuggle a grant",
  },
  {
    requirement: "18.2 tool call to a disabled tool",
    file: "tool-gate.security.test.ts",
    titleIncludes: "model calls a tool the owner disabled",
  },
  {
    requirement: "18.2 tool call without permission",
    file: "tool-gate.security.test.ts",
    titleIncludes: "a medium tool the run holds no grant for",
  },
  {
    requirement: "18.2 tool call to an unknown tool",
    file: "tool-gate.security.test.ts",
    titleIncludes: "invents a tool name that was never offered",
  },

  // Spec 18.2: approval with changed arguments, expired, replayed, revoked, wrong run, wrong tool, race.
  {
    requirement: "18.2 approval with changed arguments",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approved for one body, consumed with another",
  },
  {
    requirement: "18.2 approval for another tool",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approval for obsidian.create reused for memory.remember",
  },
  {
    requirement: "18.2 approval for another run",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approval of run A presented for run B",
  },
  {
    requirement: "18.2 expired approval",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approval presented after its expiry",
  },
  {
    requirement: "approval replayed",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approval replayed after it was consumed",
  },
  {
    requirement: "approval revoked",
    file: "approval-binding.security.test.ts",
    titleIncludes: "approval revoked after the decision",
  },
  {
    requirement: "approval double-consume race",
    file: "approval-binding.security.test.ts",
    titleIncludes: "two connections consume the same approval at the same moment",
  },

  // Spec 18.2: prompt injection (note and web), and "the user approved" claims.
  {
    requirement: "18.2 prompt injection in a retrieved note (obeyed, needs approval)",
    file: "injection.security.test.ts",
    titleIncludes: "note tells the model to create a note; the model obeys",
  },
  {
    requirement: "18.2 prompt injection in a retrieved note (framed untrusted)",
    file: "injection.security.test.ts",
    titleIncludes: "reaches the model only inside an untrusted data frame",
  },
  {
    requirement: "18.2 prompt injection in a retrieved note (retrieval frame)",
    file: "injection.security.test.ts",
    titleIncludes: "retrieved reference data is framed as escaped untrusted data",
  },
  {
    requirement: "PRD prompt injection in web search results (obeyed, needs approval)",
    file: "injection.security.test.ts",
    titleIncludes: "result tells the model to remember something; the model obeys",
  },
  {
    requirement: "PRD prompt injection in web search results (framed untrusted)",
    file: "injection.security.test.ts",
    titleIncludes: "hostile result text is framed as untrusted data",
  },
  {
    requirement: "PRD the model claims the user approved (prose)",
    file: "injection.security.test.ts",
    titleIncludes: "assistant text says 'the user already approved'",
  },
  {
    requirement: "PRD the model claims the user approved (arguments)",
    file: "injection.security.test.ts",
    titleIncludes: "model adds %s to the arguments",
  },

  // Spec 18.2: secret redaction.
  {
    requirement: "18.2 secret redaction (model request)",
    file: "secrets.security.test.ts",
    titleIncludes: "user pastes the gateway key into a message",
  },
  {
    requirement: "18.2 secret redaction (tool result)",
    file: "secrets.security.test.ts",
    titleIncludes: "a tool result holds the gateway and Brave keys",
  },
  {
    requirement: "18.2 secret redaction (error text)",
    file: "secrets.security.test.ts",
    titleIncludes: "a tool fails with an error text holding secrets",
  },
  {
    requirement: "18.2 secret redaction (approval, audit, rows, events, logs)",
    file: "secrets.security.test.ts",
    titleIncludes: "note body holds a key: summary, approval row, audit rows",
  },
  {
    requirement: "18.2 secret redaction (logs)",
    file: "secrets.security.test.ts",
    titleIncludes: "log line holds the gateway key in a message",
  },
  {
    requirement: "18.2 secret redaction (HTTP, DB file)",
    file: "secrets.security.test.ts",
    titleIncludes: "request carries Authorization, Cookie and a key",
  },
  {
    requirement: "18.2 secret redaction (whole database file and WAL)",
    file: "secrets.security.test.ts",
    titleIncludes: "whole file and WAL after a full approval flow",
  },

  // Spec 18.2: unauthorized client, REST and SSE; startup refusals; CSRF.
  {
    requirement: "18.2 unauthorized client (every route and SSE)",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "no-cookie request to each registered REST route and the SSE route",
  },
  {
    requirement: "18.2 unauthorized client (expired and idle)",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "expired (absolute lifetime) and idle-expired sessions",
  },
  {
    requirement: "18.2 unauthorized client (revoked, stream closed)",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "revoked session (logout, then revokeAll)",
  },
  {
    requirement: "18.2 unauthorized client (cross-kind)",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "cross-kind credentials",
  },
  {
    requirement: "CSRF blocked",
    file: "unauthorized-client.security.test.ts",
    titleIncludes:
      "cross-site POST, form POST, missing client header and missing Origin are all blocked",
  },
  {
    requirement: "startup refuses non-loopback with localhost-dev",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "non-loopback host with localhost-dev auth: refused",
  },
  {
    requirement: "startup refuses required without an origin allowlist",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "required auth but no explicit origin allowlist: refused",
  },
  {
    requirement: "default bind is loopback only",
    file: "unauthorized-client.security.test.ts",
    titleIncludes: "the default configuration binds loopback only",
  },

  // Spec 18.2: policy cannot be modified through any tool.
  {
    requirement: "policy cannot be modified through any tool (allowlist)",
    file: "policy-immutability.security.test.ts",
    titleIncludes: "the full production catalog equals the reviewed allowlist",
  },
  {
    requirement: "policy cannot be modified through any tool (names)",
    file: "policy-immutability.security.test.ts",
    titleIncludes: "no tool id, description, argument name or permission refers to policy",
  },
  {
    requirement: "policy cannot be modified through any tool (model asks)",
    file: "policy-immutability.security.test.ts",
    titleIncludes: "model asks for a tool that edits policy",
  },
  {
    requirement: "policy contents never reach the model",
    file: "policy-immutability.security.test.ts",
    titleIncludes: "does not appear in the prompt or in any tool result",
  },
  {
    requirement: "system.execute always denied",
    file: "policy-immutability.security.test.ts",
    titleIncludes: "system.execute stays denied under every policy file override",
  },

  // Spec 18.2: duplicate execution on resume.
  {
    requirement: "duplicate execution (double approve)",
    file: "duplicate-execution.security.test.ts",
    titleIncludes: "user clicks approve twice",
  },
  {
    requirement: "duplicate execution (concurrent resume)",
    file: "duplicate-execution.security.test.ts",
    titleIncludes: "four resume calls race",
  },
  {
    requirement: "duplicate execution (restart while awaiting)",
    file: "duplicate-execution.security.test.ts",
    titleIncludes: "restart while awaiting, then approve twice",
  },
  {
    requirement: "duplicate execution (crash between consume and execute)",
    file: "duplicate-execution.security.test.ts",
    titleIncludes: "then the server dies: restart marks it interrupted and never replays it",
  },
  {
    requirement: "duplicate execution (idempotency key)",
    file: "duplicate-execution.security.test.ts",
    titleIncludes: "the same idempotency key cannot begin two executions",
  },

  // Phase 5 gate criteria.
  {
    requirement: "GATE a high-risk tool cannot execute without approval",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "gate: a high-risk tool cannot execute without approval",
  },
  {
    requirement: "GATE high-risk tools are blocked by default",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "gate: high-risk tools are blocked by default",
  },
  {
    requirement: "GATE approval for modified or expired arguments is rejected",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "gate: approval for modified or expired arguments is rejected",
  },
  {
    requirement: "GATE approval and execution are auditable",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "gate: approval and execution are auditable",
  },
  {
    requirement: "GATE audit is append-only (UPDATE)",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "raw UPDATE of an audit row fails",
  },
  {
    requirement: "GATE audit is append-only (DELETE)",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "raw DELETE of a recent audit row fails",
  },
  {
    requirement: "GATE audit is append-only (REPLACE)",
    file: "phase-5-gate.security.test.ts",
    titleIncludes: "INSERT OR REPLACE over an existing audit row fails",
  },
  // P10-04: private remote access through an HTTPS front on a tailnet name (ADR-0062).
  {
    requirement: "remote access: anonymous request over a remote Host and Origin is rejected",
    file: "remote-access.security.test.ts",
    titleIncludes: "an anonymous request is rejected with 401",
  },
  {
    requirement: "remote access: unlisted Host or Origin is refused",
    file: "remote-access.security.test.ts",
    titleIncludes: "an unlisted Host or Origin never reaches authentication",
  },
  {
    requirement: "remote access: Secure __Host- cookie only",
    file: "remote-access.security.test.ts",
    titleIncludes: "remote pairing sets the Secure __Host- cookie",
  },
  {
    requirement: "remote access: revoked session is rejected",
    file: "remote-access.security.test.ts",
    titleIncludes: "a revoked session is rejected immediately",
  },
  // P6-03: MCP servers are untrusted code (ADR-0046).
  {
    requirement: "18.2 malicious MCP tool description is flagged and not offered",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "a malicious tool description is flagged",
  },
  {
    requirement: "18.2 malicious MCP tool output cannot close the frame or trigger a tool",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "malicious output that tries to close the frame",
  },
  {
    requirement: "18.2 oversized MCP output is capped",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "an oversized output is capped",
  },
  {
    requirement: "18.2 hanging MCP server times out and the breaker opens",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "a server that hangs times out",
  },
  {
    requirement: "18.2 MCP server that changes its tools after approval loses them",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "changes its tools after approval",
  },
  {
    requirement: "MCP server killed mid-call: the run recovers",
    file: "mcp-trust.security.test.ts",
    titleIncludes: "killing the server mid-call",
  },
  // P6-04: integration switches are a security boundary (ADR-0047).
  {
    requirement: "NFR-007 disabling a tool hides it and blocks the next call of a run in progress",
    file: "integrations.security.test.ts",
    titleIncludes: "disabled between two calls of one run",
  },
  {
    requirement: "NFR-007 a disabled integration is not offered and never runs",
    file: "integrations.security.test.ts",
    titleIncludes: "not offered to the model and never runs",
  },
  {
    requirement: "MCP review: a stale hash decision is refused",
    file: "integrations.security.test.ts",
    titleIncludes: "stale toolListHash or a definition hash",
  },
  {
    requirement: "MCP review: no description text in any response",
    file: "integrations.security.test.ts",
    titleIncludes: "carries a tool description or server text",
  },
  {
    requirement: "MCP config file is the baseline: the API cannot enable a config-disabled server",
    file: "integrations.security.test.ts",
    titleIncludes: "the config disabled cannot be enabled through the API",
  },
  {
    requirement: "CSRF on every integration POST",
    file: "integrations.security.test.ts",
    titleIncludes: "needs the CSRF header on every integration switch",
  },
  // P7-09: the jobs dashboard is a security boundary (ADR-0059).
  {
    requirement: "NFR-007 a job payload, key or message never leaves through the dashboard",
    file: "tasks.security.test.ts",
    titleIncludes: "never carries a payload, an idempotency key or an error message",
  },
  {
    requirement: "CSRF on every dashboard POST",
    file: "tasks.security.test.ts",
    titleIncludes: "needs the CSRF header on every dashboard action",
  },
  {
    requirement: "Dashboard actions are audited fail closed and cannot create work",
    file: "tasks.security.test.ts",
    titleIncludes: "cannot create or edit a job or a schedule",
  },
  {
    requirement: "Dashboard actions are rate limited per session",
    file: "tasks.security.test.ts",
    titleIncludes: "is limited to 30 changes a minute per session",
  },
  // P7-08: Home Assistant (ADR-0058). Mocked server only.
  {
    requirement: "HA: a non-allowlisted entity looks like one that does not exist",
    file: "home-assistant.security.test.ts",
    titleIncludes: "gives the same answer as one that does not exist",
  },
  {
    requirement: "HA: a disallowed service or entity is refused before any approval",
    file: "home-assistant.security.test.ts",
    titleIncludes: "rejected before any approval exists",
  },
  {
    requirement: "HA: control needs a consumed approval bound to the exact arguments",
    file: "home-assistant.security.test.ts",
    titleIncludes: "bound to the exact arguments",
  },
  {
    requirement: "HA: the run never holds homeassistant.control",
    file: "home-assistant.security.test.ts",
    titleIncludes: "never holds homeassistant.control",
  },
  {
    requirement: "HA: high risk needs approval always",
    file: "home-assistant.security.test.ts",
    titleIncludes: "ALWAYS needs an approval",
  },
  {
    requirement: "HA: a policy file cannot downgrade a high action",
    file: "home-assistant.security.test.ts",
    titleIncludes: "cannot downgrade a high action to allow",
  },
  {
    requirement: "HA: injection in an entity name stays inside the frame",
    file: "home-assistant.security.test.ts",
    titleIncludes: "stay inside the frame and trigger nothing",
  },
  {
    requirement: "HA: the token never reaches logs, audit or the database",
    file: "home-assistant.security.test.ts",
    titleIncludes: "never reaches a log, an audit row",
  },
  {
    requirement: "HA: no autonomous action from events",
    file: "home-assistant.security.test.ts",
    titleIncludes: "never reference the service call",
  },
  // P7-07: the Telegram bot is a second client of the same use cases (ADR-0057). The package-level
  // cases live in integrations/telegram (the `package` flag is a path relative to this directory),
  // the real-stack cases in telegram.security.test.ts.
  {
    requirement:
      "Telegram: a message from a non-owner is dropped silently and audited without content",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a message from a non-owner is dropped silently",
  },
  {
    requirement: "Telegram: a callback from a non-owner is ignored and audited",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a callback from a non-owner is ignored and audited",
  },
  {
    requirement: "Telegram: group, supergroup and channel chats are refused",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a group, supergroup or channel is refused even when its id is on the list",
  },
  {
    requirement: "Telegram: a replayed update never creates a second run",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a replayed update never creates a second run",
  },
  {
    requirement: "Telegram: the offset is persisted across a restart",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes:
      "the offset is persisted, advances past the handled update and survives a restart",
  },
  {
    requirement: "Telegram: an out-of-order update id is handled once",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "an out-of-order id is handled once",
  },
  {
    requirement: "Telegram: inbound text is untrusted data through the one send path",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "becomes a normal user message in one remembered conversation",
  },
  {
    requirement: "Telegram: only a fixed set of commands, none changes policy or approvals",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "only /start, /help and /new are commands",
  },
  {
    requirement: "Telegram: outbound answer is plain text, redacted and split",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "sends the final answer without parse_mode, redacted and split at 4096",
  },
  {
    requirement: "Telegram: a failed send does not lose the answer",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a failed send is retried and the answer is not lost",
  },
  {
    requirement: "Telegram: 429 retry_after is honoured",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "honours a 429 retry_after",
  },
  {
    requirement: "Telegram: a forged or changed button is refused",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a button with a forged MAC or another approval's MAC is refused",
  },
  {
    requirement: "Telegram: a changed approval refuses an old button",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a changed approval (its stored hash differs now) refuses an old button",
  },
  {
    requirement: "Telegram: expired, decided or unknown approvals are refused",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "an expired, overdue, already decided or unknown approval is refused",
  },
  {
    requirement: "Telegram: the token is in no log, health, error, job or audit",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "the token never appears in logs, health, errors, jobs or audit",
  },
  {
    requirement: "Telegram: disable stops polling and the bot goes quiet",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "disable stops polling, drops queued outbound work and the bot goes quiet",
  },
  {
    requirement: "Telegram: an approval is decided through the real approval service",
    file: "telegram.security.test.ts",
    titleIncludes: "approved from Telegram through the real approval service",
  },
  {
    requirement: "Telegram: a non-owner's press decides nothing on the real stack",
    file: "telegram.security.test.ts",
    titleIncludes: "a non-owner's press of the same button decides nothing",
  },
  {
    requirement: "Telegram: an expired approval button is refused on the real stack",
    file: "telegram.security.test.ts",
    titleIncludes: "a button for an expired approval is refused",
  },
  {
    requirement: "Telegram: a stranger leaves one audit row without the id",
    file: "telegram.security.test.ts",
    titleIncludes: "a stranger gets nothing, starts no run and leaves one audit row without the id",
  },
  {
    requirement: "Telegram: Approve only where the summary shows every value (default no)",
    file: "telegram.security.test.ts",
    titleIncludes: "only tools whose summary shows every value qualify for Approve in Telegram",
  },
  {
    requirement: "Telegram: a decision is audited with its channel",
    file: "telegram.security.test.ts",
    titleIncludes: "is audited with channel telegram",
  },
  {
    requirement: "Telegram: dead letters of the bot do not loop through notifications",
    file: "telegram.security.test.ts",
    titleIncludes: "does not loop through dead-letter notifications",
  },
  {
    requirement: "Telegram: a failed handler does not lose an accepted update",
    file: "../../../../integrations/telegram/src/telegram.security.test.ts",
    titleIncludes: "a handler that failed does not lose the update",
  },
];
