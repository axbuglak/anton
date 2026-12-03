# Architecture
* [Modular monolith](modular-monolith.md) - One backend process hosts distinct modules behind interfaces; all clients are thin and share it.
* [Package boundaries and dependency rules](package-boundaries.md) - Dependencies point inward; the core imports no vendor SDK, framework or client, and apps/server is the only wiring point.
* [Bounded agent loop](agent-loop.md) - Agentic means a bounded model and tool loop (runAgent, packages/agent-runtime) governed by application policy and hard limits, not autonomous multi-agent behavior.
* [Tool execution pipeline](tool-execution-pipeline.md) - Every tool call, native or MCP, passes one ordered pipeline; the model proposes and the application decides.
