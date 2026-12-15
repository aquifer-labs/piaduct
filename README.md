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
2. **Virtual Model Router (`extensions/router.ts`, `piaduct/auto`)**: Google-first default (`gemini-4-neon` orchestrator/hard tasks, `gemini-4-hydrogen` daily driver, `gemini-3.5-flash-lite` fast triage, sticky continuations to protect prompt caches, failover/executor on `openai-codex` `gpt-6.2-sol` / `gpt-6.1-terra` / `gpt-6-luna` and local LM Studio e.g. Gemma 4 MLX; manual-only session `judge` mode on `gpt-6.3-astra`), Paid API mode (`api`), ToS-safe autonomous routing (`autonomousWakeMode` + `automationMode` + `[Routine:api]`/`[Routine:codex]` for Orca and OpenBot wake/routine envelopes with fail-closed consumer OAuth blocking), plus `/router [google|api|hybrid|codex|judge|local [model]|triage on|off|status]` and optional fail-open local triage (`router.triageEnabled`).
3. **Subagent Delegation (`extensions/delegate.ts`, `delegate` tool)**: spawns isolated headless Pi workers (`codex` → `gpt-6.2-sol`, `google` → `gemini-4-hydrogen`, `structured` → `gpt-6.1-terra`, `fast`/`scout` → `flash-lite`/`gpt-6-luna`, `local` → LM Studio) inheriting profile guardrails, blocking recursion (`--exclude-tools delegate`), and never auto-dispatching `gpt-6.3-astra`.
4. **Deterministic Guardrails (`extensions/guardrails.ts`)**: `tool_call` gates enforcing protected paths, macOS route-pinning invariants, corporate provider allowlists/blocklists (e.g., blocking consumer OAuth tiers inside corporate profiles), and external JSON deny overlays.
5. **FreeHand Budget Meter & Spill Hygiene (`extensions/budget-meter.ts`)**: live compact status (`t`, `in`, `out`, `cache%`, `$cost`, `elapsed`) + head/tail truncation of oversized `bash`/`read` outputs with full spill saved to a private `0600` file.
6. **Artesian Native Pi Lifecycle (`aquifer-labs/artesian/plugins/artesian/pi`)**: memory anchor recovery, compaction checkpointing, and optional dreaming now run natively inside the Artesian Pi package (no duplicate hook in Piaduct).
7. **Curated Engineering Skills (`extensions/pstack-roles.ts`, `scripts/sync-pstack-curated.sh`)**: syncs only 15 high-signal engineering/testing/multi-agent skills from `backnotprop/pstack` alongside native `ponytail` (`DietrichGebert/ponytail`) and filters out `~/.agents/skills/**` via `"skills": ["!~/.agents/skills/**"]` in profile `settings.json` to eliminate HarnessTax.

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
npm run ci
```

This runs `npm test`, `npm run check:leaks`, and `npm run test:governance`.

## Community & Governance

- [CONTRIBUTING.md](CONTRIBUTING.md) — issue triage, regression evidence, `npm run ci`, and DCO sign-off (`git commit -s`)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — Contributor Covenant 2.1
- [SECURITY.md](SECURITY.md) — private vulnerability reporting and security boundaries

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/PHASE2-HANDOFF.md](docs/PHASE2-HANDOFF.md).
