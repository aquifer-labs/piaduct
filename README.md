<!-- SPDX-License-Identifier: Apache-2.0 -->

# Piaduct

**Minimalist, transparent Pi agent harness — zero-bloat conduit between Artesian memory, corporate/personal overlays, and frontier/local LLMs.**

Piaduct follows the hydraulic naming family of [Aquifer Labs](https://github.com/aquifer-labs):

- **Artesian** — pressurized memory & context control plane (ACC `headgate`, `aquifer`, `headrace`).
- **Piaduct** *(Pi + Aqueduct)* — lightweight terminal harness bridging memory layers and models without HarnessTax.
- **OpenHavn** — fleet governor, lifecycle receipts, and visual macOS Deck sitting above the runtime.

## What Piaduct Adds (Without HarnessTax)

Piaduct keeps Pi's `<1K`-token core prompt and 4 native tools (`read`, `write`, `edit`, `bash`), adding only modular, deterministic extensions:

1. **Profile Isolation (`bin/piaduct <profile>`)**: separates `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `ARTESIAN_CONFIG`, and JSON policy overlays (`PIADUCT_PROFILE_CONFIG`) so personal and corporate contours never cross-contaminate credentials, memories, or data.
2. **Virtual Model Router (`extensions/router.ts`, `piaduct/auto`)**: Google-first default (`google-ai-ultra` with sticky turn continuations to protect prompt caches, automatic failover to `openai-codex` and local OpenAI-compatible servers like LM Studio), plus `/router [google|hybrid|codex|local|status]`.
3. **Deterministic Guardrails (`extensions/guardrails.ts`)**: `tool_call` gates enforcing protected paths, macOS route-pinning invariants, corporate provider allowlists/blocklists (e.g., blocking consumer OAuth tiers inside corporate profiles), and external JSON deny overlays.
4. **FreeHand Budget Meter & Spill Hygiene (`extensions/budget-meter.ts`)**: live compact status (`t`, `in`, `out`, `cache%`, `$cost`, `elapsed`) + head/tail truncation of oversized `bash`/`read` outputs with full spill saved to a private `0600` file.
5. **Artesian Compaction Lifecycle (`extensions/memory-lifecycle.ts`)**: MVP pre/post-compaction anchor persistence (`artesian memory anchor set` / `recover`) until Phase 2 native integration inside `aquifer-labs/artesian`.
6. **Curated Engineering Skills (`extensions/pstack-roles.ts`, `scripts/sync-pstack-curated.sh`)**: syncs only 15 high-signal engineering/testing/multi-agent skills from `backnotprop/pstack` alongside native `ponytail` (`DietrichGebert/ponytail`) to avoid prompt bloat.

## Quick Start

```bash
# 1. Copy an example policy outside the repo
mkdir -p ~/.config/piaduct/profiles
cp profiles/personal.example.json ~/.config/piaduct/profiles/personal.json

# 2. Configure ~/.pi/profiles/personal/settings.json with Piaduct, Artesian, and Ponytail
# 3. Launch
./bin/piaduct personal
```

Inside Pi:
- `/login google-ai-ultra` and `/login openai-codex` (one-time OAuth setup per machine/profile)
- `/model` → pick `piaduct/auto`
- `/router status` / `/piaduct-roles` / `/memory-anchor`

## Tests & Hygiene

```bash
npm test
npm run check:leaks
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/PHASE2-HANDOFF.md](docs/PHASE2-HANDOFF.md).
