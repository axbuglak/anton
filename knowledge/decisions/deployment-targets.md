---
type: Decision
title: Deployment targets and remote access
description: "Develop on the Mac, deploy later to Linux via Docker Compose, reach it over a private network only."
tags: [deployment, docker, tailscale, hardware]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

First host is the user MacBook, run directly with Node. Later host is a Linux mini-PC or Raspberry Pi, chosen by benchmarks, not guessed.

- The model is remote through the gateway, so the host needs no local inference. Local STT, embeddings and OCR are the heavy optional loads to benchmark.
- Docker Compose with persistent volumes, a non-root container, no Docker socket, no secrets in the image.
- Remote access through Tailscale or an equivalent private network with TLS and required auth. No public port forwarding.
- Auth is mandatory before any non-localhost access, and startup refuses a non-loopback bind without it.
- Mobile candidate: React Native with Expo. Desktop candidate: Tauri. Both are decided later by ADR after the web API stabilizes.

# Related Concepts
- [Security invariants](../requirements/security-invariants.md): remote access must satisfy the invariants
