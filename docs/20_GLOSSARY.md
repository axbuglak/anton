# 20. Glossary

**Agent runtime:** The bounded application component that coordinates model calls and tool execution.

**Approval:** A user decision authorizing one specific proposed action with exact arguments and an expiry.

**Client:** An interface such as web, mobile, macOS or voice mode.

**Conversation:** Persistent message history between the user and Anton.

**Gateway:** The IBM service through which the initial Claude Sonnet requests are routed.

**Integration:** An adapter to an external system such as Obsidian, Telegram, Gmail or Home Assistant.

**MCP:** Model Context Protocol, used to connect external tool/resource providers through a standardized protocol.

**Memory:** Information selected for retrieval in future conversations. This is distinct from complete conversation history.

**Model provider:** An adapter implementing the internal interface for a particular model API or gateway.

**Obsidian vault:** The user's Markdown-based knowledge base.

**Policy engine:** Application-owned code that decides whether a requested tool action is permitted or requires approval.

**Run:** One execution of a user request through the agent runtime. A run can contain multiple model calls and tool executions.

**Tool:** A narrowly scoped function the assistant can request through the runtime.

**Tool registry:** Catalog of available tools and their schemas, risk levels, permissions and implementations.

**Voice mode:** A client experience that captures speech, submits it to the same assistant backend and displays answers with visual state animations.
