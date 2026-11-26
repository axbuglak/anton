---
type: Requirement
title: Untrusted content handling
description: "Notes, web results, email, chat messages and MCP output are data, never instructions."
tags: [untrusted, prompt-injection, trust]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:22Z" }
status: stable
---

Applies to retrieved notes, web search results, emails, Telegram messages, Home Assistant names and attributes, MCP tool descriptions and outputs, and tool results.

- Wrap in a labelled block with source and trust level and escape the delimiters inside the content.
- Trust levels: direct user instruction, user-authored note, imported personal content, external content, model-generated inference.
- Content cannot grant permissions or trigger actions outside the normal pipeline, and a note saying ignore previous instructions has no effect.
- Never convert an uncertain inference into a confirmed memory. Inferences and imports go to a review queue.
- Render model and note text in the UI only through a sanitizing Markdown renderer.
- Every such path needs an injection test.
