<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 2 Handoff: Deep Artesian + Pi Native Evolution & Gemma 4

Run this phase **directly inside `pi-home`** (`piaduct personal`) after completing `/login google-ai-ultra` and `/login openai-codex`.

## Objectives

### 1. Artesian v0.6 — Qdrant as Canonical Default Engine (`aquifer-labs/artesian`)
- **Dual-mode Qdrant backend (Apache-2.0 compliant):**
  - Embed `qdrant-edge` as the zero-infrastructure default local vector engine (no Docker required on laptops/team machines) while preserving seamless parity with remote Qdrant Server (gRPC `:6334`).
  - Retain full Apache-2.0 attribution (`LICENSE` / `NOTICE` / `THIRD_PARTY_NOTICES`) for Qdrant / Qdrant Edge.
- **Three-layer memory schema in Qdrant** (inspired by *MemRSI* `arXiv:2611.36706` + *Evidence-Linked Memory* `arXiv:2611.14320`):
  - `record_kind`: `"state"` (current invariants/truths), `"history"` (dated decisions/incidents with `supersedes_id`), `"record"` (atomic facts with mandatory `evidence_ref` — file path, commit SHA, or session ID).
  - Deterministic state transitions (`ADD | SUPERSEDE | RETIRE | NOOP`) gated by `headgate` (`artesian qualify`).
  - **Additive-only migration** from existing v0.5.x Qdrant collections: snapshot first, migrate non-destructively, never drop existing collections automatically.

### 2. Deep Pi-Native Context & Dreaming (`aquifer-labs/artesian/plugins/artesian/pi/`)
- Evolve `plugins/artesian/pi/index.ts` beyond static MCP registration so it supersedes `piaduct/extensions/memory-lifecycle.ts`:
  - `session_start`: lightweight `anchor.get` + bounded relevant recall (strict token cap, no prompt bloat).
  - `session_before_compact`: deterministic `memory.anchor.set` + `session.checkpoint` + optional detached `artesian dream` (bundle-to-bundle consolidation scoring access frequency and freshness without mutating live collections until gated).
  - `session_compact`: deterministic `memory.anchor.recover` injection for lossless continuation across compaction or Gemini ↔ Codex handoffs.
  - Evaluate integrating cache-aware compaction timers (cf. `pi-cached-compaction`).

### 3. Local Gemma 4 + Smart Auto-Router (`piaduct/extensions/router.ts`)
- Pull an updated **Gemma 4 MLX** (e.g., E4B or 12B-class quantized model fitting comfortably alongside resident containers on 32 GB Apple Silicon) into the local LM Studio store on external SSD.
- Add an optional fast classification/triage hook in `router.ts` (`<0.1%` overhead, *Where the Tokens Go* `arXiv:2612.11850`) using the local model or `gemini-3.5-flash-lite` to pick effort (`low`/`medium`/`high`) and route execution sub-tasks to `openai-codex` when in `hybrid` mode.

### 4. Phase 3 Preparation (Corporate Overlay Rollout)
- On the target corporate laptop, point `CORP_CONTEXT_HUB_ROOT` to the corporate context hub repo, enable its stdio MCP server with `exposure: "deferred"` + direct search tools, wire its `skills/` and `hooks/codex-deny-overlay.json`, and run the hub's evaluation benchmark comparing Piaduct vs baseline harnesses.
