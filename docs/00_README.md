
# Anton — Complete Project Specification
# Jarvice style

---

# Anton — Project Blueprint

**Purpose:** A detailed, implementation-oriented specification for building a self-hosted, AI-provider-agnostic personal assistant.

This repository is intended to be handed to an AI coding agent. It describes the product, architecture, constraints, implementation sequence, interfaces, security model, operational expectations, and acceptance criteria. It is not a request to generate the entire system in one pass. The coding agent must implement incrementally, keep the project runnable, and update the documentation as decisions are made.

## Current decisions

| Area | Decision |
|---|---|
| Product | Personal, self-hosted AI assistant |
| Initial model | Claude Sonnet through an IBM gateway |
| AI architecture | Provider-agnostic adapter; no provider-specific logic in the agent core |
| Initial host | User's MacBook, running locally |
| Future host | Linux mini-PC or Raspberry Pi; hardware not yet selected |
| First client | Web interface |
| Future clients | Mobile application, macOS application, dedicated visual voice mode |
| Backend preference | Node.js + TypeScript |
| Initial database | SQLite |
| Knowledge base | Obsidian vault, treated as human-readable source of truth |
| Tool interoperability | Native TypeScript tools plus MCP |
| Deployment | Local development first; portable Linux deployment later |

## Product vision

Anton is one persistent assistant with multiple interfaces. The web app, future phone app, macOS app and voice mode must all connect to the same backend and share identity, conversations, memory, tools, permissions and task state.

The model is replaceable. Claude Sonnet is the first model, not the owner of the assistant's identity or state.

## Documentation map

- `docs/01_PRODUCT_VISION.md` — product goals, non-goals and user experience
- `docs/02_REQUIREMENTS.md` — functional and non-functional requirements
- `docs/03_ARCHITECTURE.md` — system architecture and boundaries
- `docs/04_TECH_STACK.md` — proposed technologies and rationale
- `docs/05_MODEL_PROVIDER_LAYER.md` — IBM gateway and provider abstraction
- `docs/06_AGENT_RUNTIME.md` — agent loop, tool calling and run lifecycle
- `docs/07_MEMORY_AND_OBSIDIAN.md` — memory model, Obsidian and retrieval
- `docs/08_TOOLS_AND_MCP.md` — tool registry, MCP and integrations
- `docs/09_SECURITY_AND_APPROVALS.md` — trust, permissions, approvals and threat model
- `docs/10_INTERFACES_AND_API.md` — web, future clients and backend API
- `docs/11_VOICE_MODE.md` — speech input and animated visual assistant
- `docs/12_STORAGE_AND_DATA_MODEL.md` — SQLite entities and persistence
- `docs/13_EVENTS_AND_BACKGROUND_JOBS.md` — scheduler and proactive behavior
- `docs/14_DEPLOYMENT_AND_OPERATIONS.md` — Mac development and Linux deployment
- `docs/15_IMPLEMENTATION_ROADMAP.md` — phased build plan and acceptance criteria
- `docs/16_CODING_AGENT_INSTRUCTIONS.md` — instructions for the AI coding agent
- `docs/17_OPEN_DECISIONS.md` — unresolved decisions and validation tasks
- `docs/18_TESTING_STRATEGY.md` — testing approach and quality gates
- `docs/19_PROJECT_STRUCTURE.md` — suggested monorepo layout
- `docs/20_GLOSSARY.md` — shared terminology

## How the coding agent should use this specification

1. Read this README and all documentation before making architectural changes.
2. Inspect the existing repository before creating or replacing files.
3. Convert the roadmap into small, verifiable tasks.
4. Implement only the current phase unless explicitly asked to continue.
5. Keep `main` runnable after each meaningful change.
6. Do not invent undocumented IBM gateway endpoints, authentication formats or API capabilities. Inspect the supplied gateway documentation/configuration and confirm behavior with integration tests.
7. Record deviations and decisions in `docs/17_OPEN_DECISIONS.md` or a new Architecture Decision Record (ADR).
8. Never commit secrets, real API keys, personal data or a real Obsidian vault.
9. Prefer simple, maintainable solutions over premature infrastructure.
10. Update this documentation when the implementation changes.

## Important implementation philosophy

- Modular monolith first; no microservices initially.
- One central backend; multiple independent clients.
- Explicit provider abstraction; no model-specific assumptions in core logic.
- Native typed tools internally; MCP at interoperability boundaries.
- SQLite for initial operational persistence.
- Obsidian for human-readable knowledge.
- Durable execution state and approvals.
- Least privilege and explicit authorization for consequential actions.
- Build in phases; do not attempt a giant one-shot implementation.


---

