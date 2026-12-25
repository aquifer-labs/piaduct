<!-- SPDX-License-Identifier: Apache-2.0 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/piaduct-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/piaduct-hero-light.svg">
    <img alt="Piaduct v0.0.6 — fail-closed Pi agent runtime, routing guard & delegation harness" src="docs/assets/piaduct-hero-light.svg" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/piaduct-badges-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/piaduct-badges.svg">
    <img alt="v0.0.6, Node 24+, Pi 1.10+, Env Isolation, Scoped Spills, Orca + Artesian, Apache-2.0" src="docs/assets/piaduct-badges.svg">
  </picture>
</p>

**Fail-closed Pi agent harness — zero-bloat conduit between Artesian memory, isolated profile policies, OS-native resource/shell guardrails, and frontier/local LLMs.**

Piaduct builds on [Pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) (MIT License) without modifying Pi's core or inflating its prompt. It belongs to the [Aquifer Labs](https://github.com/aquifer-labs) ecosystem:

- **Artesian** — boundary-isolated memory & context governor (Qdrant / `qdrant-edge`, ACC `headgate`, scoped anchors, compaction governor).
- **Piaduct** *(Pi + Aqueduct)* — lightweight, fail-closed extension & profile runtime for Pi.

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/piaduct-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/piaduct-architecture.svg">
    <img alt="Piaduct v0.0.6 fail-closed runtime and delegation architecture" src="docs/assets/piaduct-architecture.svg" width="100%">
  </picture>
</p>

---

## Pi / Piaduct Layer Boundaries

| Layer | License | Responsibility |
| --- | --- | --- |
| **[Pi](https://github.com/earendil-works/pi)** (`@earendil-works/pi-coding-agent`) | MIT | Minimal terminal coding agent, `<1K`-token core prompt, 4 native tools (`read`, `write`, `edit`, `bash`), OAuth providers, extension & virtual-model APIs. |
| **Piaduct** | Apache-2.0 | Profile isolation (`bin/piaduct <profile>`), fail-closed `piaduct/auto` router, bounded `delegate` tool with streaming JSONL decoder, `envBindings` isolation, scoped `0600` spills, terminal `compaction_livelock` handling, OS-native `resource-guard`, in-process `shell-guard`, `/quota-usage` meter, pluggable host adapters (`hosts: ["orca"]`), and CLI tools (`piaduct guard`, `piaduct skills`). |
| **[Artesian](https://github.com/aquifer-labs/artesian)** (`plugins/artesian/pi`) | Apache-2.0 | Native `session_start` anchor restore, `session_before_compact` / `session_compact` checkpointing & recovery, compaction livelock governor, optional dreaming, and MCP memory tools. |

Piaduct works **completely standalone** in any terminal (`hosts: []`) and integrates 1:1 with multi-agent hosts like **Orca** (`hosts: ["orca"]`, see [docs/ORCA-INTEGRATION.md](docs/ORCA-INTEGRATION.md)) or **OpenBot** when enabled.

---

## Quick Start

### Prerequisites

- **Node.js >= 24** (runs Piaduct's `.ts` modules directly via native TypeScript stripping)
- **Pi CLI >= 1.10.0** (`@earendil-works/pi-coding-agent`, MIT License)
- **Artesian >= 0.5.24** *(optional, recommended for persistent memory & lossless compaction)*

```bash
npm install -g @earendil-works/pi-coding-agent
pi --version
```

### 5-Minute Setup

1. **Clone Piaduct** outside any separate work contour:

   ```bash
   git clone git@github.com:aquifer-labs/piaduct.git ~/piaduct
   ```

2. **Create an external profile overlay** (never commit secrets, internal URLs, or personal paths into this repo):

   ```bash
   mkdir -p ~/.config/piaduct/profiles ~/.pi/profiles/personal ~/.local/bin
   cp ~/piaduct/profiles/personal.example.json ~/.config/piaduct/profiles/personal.json
   ln -sf ~/piaduct/bin/piaduct ~/.local/bin/piaduct
   ```

3. **Create `~/.pi/profiles/personal/settings.json`**:

   ```json
   {
     "packages": [
       "/path/to/piaduct",
       "/path/to/artesian"
     ],
     "skills": [
       "!~/.agents/skills/**"
     ],
     "defaultProvider": "piaduct",
     "defaultModel": "auto",
     "defaultThinkingLevel": "high",
     "retry": {
       "enabled": true,
       "maxRetries": 6,
       "baseDelayMs": 2000,
       "maxAgentDelayMs": 30000
     }
   }
   ```

   Keeping `"!~/.agents/skills/**"` prevents unrelated skills from inflating every system prompt (*HarnessTax*). Expanding `"retry"` widens transient backoff from Pi's `14s` default (`2+4+8s`) to `90s` (`2+4+8+16+30+30s`) and leaves headroom above `router.maxSameModelTransientRetries` (default `3`, so `retry.maxRetries >= maxSameModelTransientRetries + 2`) so cross-model failover fires cleanly; `router.maxStreamRecoveryRetries` (default `2`) bounds mid-turn stream-abort recoveries.

4. **Launch & Sign In**:

   ```bash
   piaduct personal
   ```

   Inside Pi:
   - `/login google-ai-ultra` and `/login openai-codex` (or configure paid `GEMINI_API_KEY` via a `0600` key file with Vertex env vars unset for API mode)
   - `/model` → select `piaduct/auto`
   - `/router status` — inspect active route (`google` / `api` / `hybrid` / `orchestrator` / `codex` / `judge` / `local`)
   - `/quota-usage` — inspect per-model tokens, cost, and cache hit rate
   - `/resources` — inspect OS-native RAM / pressure / swap headroom

---

## Core Extensions & Security Hardening (v0.0.6)

- **Fail-Closed Automation Routing (`extensions/router.ts`, `piaduct/auto`):** Keeps interactive human turns on the chosen primary provider and sticks to the active model across tool continuations to preserve prompt caches. For API-only routines, webhooks, and manual routine tests, set `router.automationMode: "api"`. With no `allowedProviders` entries, the router uses `router.apiProvider` (default `google`); list extra API providers in `allowedProviders` and veto providers with `blockedProviders`. Retries, continuations, and delegates enforce the same policy — a `[Routine:codex]` tag cannot override it. Set `PIADUCT_AUTOMATION=1` when a launcher sends plain prompts without a routine envelope.
- **Retry Policy & Terminal `compaction_livelock` (`lib/retry-policy.ts`):** `compaction_livelock` is terminal and takes precedence over transient transport retry, stream recovery, and quota/rate-limit failover even in mixed errors. The router emits the bare terminal code so embedded provider text cannot trigger native retry or compaction loops. See [docs/retry-policy.md](docs/retry-policy.md).
- **Environment Isolation (`lib/profile-config.ts`, `bin/piaduct`):** Profiles with `profileKind: "isolated"` or `"nda"` reject inherited environment variables outside the platform baseline and their explicit `envBindings` allowlist, validated before launch. Other profile kinds can opt in by declaring `envBindings` (e.g., `["GEMINI_API_KEY"]`).
- **Bounded Delegation & Streaming JSONL Decoder (`extensions/delegate.ts`):** `delegate` tool & `/second-opinion` enforce strict non-recursion (`PIADUCT_SUBAGENT=1`), concurrency caps (`maxConcurrentDelegates`), fail-honest `provider`/`model` overrides, and host liveness hooks (`lib/hosts/`). `createSubagentJsonlDecoder` consumes worker stdout incrementally with a `2 MiB` line cap, retaining only the latest assistant result.
- **Scoped Spill Hygiene (`extensions/budget-meter.ts`, `extensions/usage-tracker.ts`):** Shares `toolResultMaxChars` across text and structured output per tool batch, spilling the largest blocks to private `0600` profile/session directories. Unchanged local reads reuse existing spill references; potentially mutating tools clear them.
- **In-Process Shell & Resource Guards (`lib/shell-guard.ts`, `lib/platform/`):** Zero-subprocess command/path evaluator loading only the active OS (`darwin` / `linux` / `win32`) plus domain modules (`core`, `software-engineering`, `data-engineering`), `en`/`ru` locales, `readonlyUsers` allowlists, and `piaduct guard --harness claude|codex` parity.
- **Skills Audit & Offline Evidence Grader (`piaduct skills`, `lib/evidence-grader.ts`):** Flags cross-harness skill bloat (`>25` skills triggers a HarnessTax warning), syncs allowlisted skill symlinks into Pi profiles, and grades evidence bundles offline.

---

## Verification

```bash
npm run ci   # unit tests (node --test) + leak check + governance tests
```

All core invariants — including mixed-error `compaction_livelock` precedence, fail-closed automation routing, isolated/NDA env validation, streaming JSONL decoding, scoped spill reuse, and offline evidence grading — are covered by regression tests under `test/`.

## Attribution & License

- **Piaduct** is licensed under the **Apache License 2.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)).
- **Pi** (`@earendil-works/pi-coding-agent`) is created by Mario Zechner / Earendil Works and licensed under the **MIT License** ([upstream repository](https://github.com/earendil-works/pi)). Piaduct consumes Pi purely as an external `peerDependency` and extension host.

## Documentation & Community

- [docs/retry-policy.md](docs/retry-policy.md) — retry, failover, and terminal `compaction_livelock` precedence
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — module boundaries, host adapters, and design invariants
- [docs/ORCA-INTEGRATION.md](docs/ORCA-INTEGRATION.md) — native integration guide for Orca bots, approvals, Artesian compaction, and worker lifecycle
- [CONTRIBUTING.md](CONTRIBUTING.md) — PR workflow, `npm run ci`, and DCO sign-off (`git commit -s`)
- [SECURITY.md](SECURITY.md) — vulnerability reporting & credential boundaries
