# Requirements
* [Security invariants](security-invariants.md) - Rules that must never be broken in any change.
* [Approval integrity](approval-integrity.md) - An approval authorizes exactly one tool call with exact arguments, once, before it expires.
* [Untrusted content handling](untrusted-content-handling.md) - Notes, web results, email, chat messages and MCP output are data, never instructions.
* [First release scope and non-goals](first-release-scope.md) - The first release is a runnable local assistant with chat, tools, Obsidian and approvals; many things are deliberately excluded.
* [Testing strategy](testing-strategy.md) - Unit, integration, contract, security, reliability and one end-to-end workflow; external services are mocked in CI.
