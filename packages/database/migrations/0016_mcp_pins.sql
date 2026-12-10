-- 0016: MCP server pins (P6-03, ADR-0046). Forward-only, additive: two new tables.
--
-- One row per configured server (what identity was pinned and the hash of its tool list) and one
-- row per discovered tool (the hash of its cleaned definition and the user's review status).
-- Only hashes, closed codes and raw tool names are stored: never a description, a schema, an
-- argument, an env value or a secret. A tool name is server-supplied text: it is bounded and
-- limited to a plain character set, and the application shows it as plain text only.
-- Timestamps follow the rule of 0001 (IS, because an unparsable value gives NULL).
CREATE TABLE mcp_server_pins (
  server_id TEXT PRIMARY KEY CHECK (server_id GLOB '[a-z]*' AND server_id NOT GLOB '*[^a-z0-9_-]*' AND length(server_id) <= 32),
  identity_hash TEXT NOT NULL CHECK (length(identity_hash) = 64 AND identity_hash NOT GLOB '*[^0-9a-f]*'),
  tool_list_hash TEXT NOT NULL CHECK (length(tool_list_hash) = 64 AND tool_list_hash NOT GLOB '*[^0-9a-f]*'),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at)
);

CREATE TABLE mcp_tool_pins (
  server_id TEXT NOT NULL REFERENCES mcp_server_pins (server_id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64 AND tool_name NOT GLOB '*[^A-Za-z0-9_.-]*'),
  definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64 AND definition_hash NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (status IN ('approved', 'needs_review', 'rejected')),
  -- Comma-separated closed codes (the domain list); empty when the tool is not flagged.
  suspicious_codes TEXT NOT NULL CHECK (length(suspicious_codes) <= 200 AND suspicious_codes NOT GLOB '*[^a-z_,]*'),
  PRIMARY KEY (server_id, tool_name)
) WITHOUT ROWID;
