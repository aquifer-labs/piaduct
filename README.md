<!-- SPDX-License-Identifier: Apache-2.0 -->

# Piaduct

**Minimalist, modular Pi agent harness — zero-bloat conduit between Artesian memory, isolated profile policies, OS-native resource/shell guardrails, and frontier/local LLMs.**

Piaduct builds on [Pi (`@earendil-works/pi-coding-agent`)](https://github.com/earendil-works/pi) (MIT License) without modifying Pi's core or inflating its prompt. It belongs to the [Aquifer Labs](https://github.com/aquifer-labs) ecosystem:

- **Artesian** — pressurized memory & context control plane (Qdrant / `qdrant-edge`, ACC `headgate`, anchors, dreaming).
- **Piaduct** *(Pi + Aqueduct)* — lightweight extension & profile harness for Pi.

---

## Pi / Piaduct 101 (Zero to Working)

### Pi vs Piaduct — What Each Layer Owns

| Layer | License | Responsibility |
|---|---|---|
| **[Pi](https://github.com/earendil-works/pi)** (`@earendil-works/pi-coding-agent`) | MIT | Minimal terminal coding agent, `<1K`-token core prompt, 4 native tools (`read`, `write`, `edit`, `bash`), OAuth providers, extension & virtual-model APIs. |
| **Piaduct** | Apache-2.0 | Profile isolation (`bin/piaduct <profile>`), `piaduct/auto` ToS-safe router, bounded `delegate` tool + `/second-opinion`, in-process i18n `shell-guard` & OS-native `resource-guard`, `/quota-usage` meter, pluggable host adapters (`hosts: ["orca"]`), and unified CLI tools (`piaduct guard`, `piaduct skills`). |
| **[Artesian](https://github.com/aquifer-labs/artesian)** (`plugins/artesian/pi`) | Apache-2.0 | Native `session_start` anchor restore, `session_before_compact` / `session_compact` checkpointing & recovery, optional background dreaming, and MCP memory tools. |

Piaduct works **completely standalone** in any terminal (`hosts: []`) and integrates 1:1 with multi-agent hosts like **Orca** (`hosts: ["orca"]`, see [docs/ORCA-INTEGRATION.md](docs/ORCA-INTEGRATION.md)) or **OpenBot** when enabled.

### Prerequisites

- **Node.js >= 24** (runs Piaduct's `.ts` modules directly via native TypeScript stripping)
- **Pi CLI >= 1.10.0** (`@earendil-works/pi-coding-agent`, MIT License)
- **Artesian >= 0.5.24** *(optional, recommended for persistent memory & lossless compaction)*

```bash
npm install -g @earendil-works/pi-coding-agent
pi --version
```

### 5-Minute Setup (From Scratch)

1. **Clone Piaduct** (outside any corporate workspace if you also maintain separate contours):

   ```bash
   git clone git@github.com:aquifer-labs/piaduct.git ~/piaduct
   ```

2. **Create an external profile overlay** (never store secrets, corporate URLs, or personal paths inside this repo):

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

   Keeping `"!~/.agents/skills/**"` prevents Pi from loading dozens of unrelated skills into every system prompt (*HarnessTax*). Expanding `"retry"` widens transient backoff from Pi's `14s` default (`2+4+8s`) to `90s` (`2+4+8+16+30+30s`) and leaves headroom above `router.maxSameModelTransientRetries` (default `3`, so `retry.maxRetries` should be `>= maxSameModelTransientRetries + 2`) so cross-model failover fires cleanly; `router.maxStreamRecoveryRetries` (default `2`) bounds mid-turn provider stream-abort recoveries.

4. **Launch & Sign In**:

   ```bash
   piaduct personal
   ```

   Inside Pi:
   - `/login google-ai-ultra` and `/login openai-codex` (or configure Paid `GEMINI_API_KEY` via `0600` key file + `unset GOOGLE_GENAI_USE_VERTEXAI GOOGLE_CLOUD_PROJECT GOOGLE_CLOUD_LOCATION` for API mode)
   - `/model` → select `piaduct/auto`
   - `/router status` — inspect active route (`google` / `api` / `hybrid` / `orchestrator` / `codex` / `judge` / `local`)
   - `/quota-usage` — inspect per-model tokens, cost, and cache hit rate
   - `/resources` — inspect OS-native RAM / pressure / swap headroom

---

## Core Extensions & CLI Tools

1. **Profile Isolation (`piaduct <profile>`)**: isolates `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `ARTESIAN_CONFIG`, and JSON policy overlays (`~/.config/piaduct/profiles/<profile>.json`).
2. **ToS-Safe Virtual Router (`extensions/router.ts`, `piaduct/auto`)**: keeps interactive human turns on your chosen primary provider, sticks to the active model across tool continuations to protect prompt caches, retries transient network/TLS/WebSocket drops on the same model (`maxSameModelTransientRetries`, default `3`) before failing over, recovers missed mid-turn provider stream failures (`maxStreamRecoveryRetries`, default `2`) across providers, and automatically routes non-human turns (`autonomous_wake` / `[Routine:codex]` / `[Routine:api]`) away from consumer OAuth tiers.
3. **Bounded Subagents (`extensions/delegate.ts`)**: `delegate` tool & `/second-opinion` command with strict non-recursion (`PIADUCT_SUBAGENT=1`), configurable concurrency cap (`maxConcurrentDelegates`), explicit fail-honest `provider`/`model` overrides, and automatic host liveness reporting (`lib/hosts/`).
4. **In-Process Shell Guard (`lib/shell-guard.ts`, `piaduct guard`)**: zero-subprocess command/path evaluator composed from active OS-platform rules (`darwin`/`linux`/`win32` — only the current OS loads at runtime) and Lego domain modules (`core`, `software-engineering`, `data-engineering`), supporting `en`/`ru` locales (`lib/i18n.ts`), `readonlyUsers` DB account allowlists, and `piaduct guard --harness claude|codex` parity.
5. **OS-Native Resource Guard (`lib/platform/`, `lib/resource-guard.ts`)**: dynamically loads only the active OS backend (`darwin` XNU `sysctl`/`vm_stat`, `linux` `/proc` + PSI, or `win32`).
6. **Skills Audit & Sync (`piaduct skills audit|sync`)**: inspect cross-harness skill bloat (`>25` skills triggers a HarnessTax warning) and sync allowlisted curated skill symlinks into Pi profiles without polluting other harnesses.
7. **Token & Spill Hygiene (`extensions/budget-meter.ts`, `extensions/usage-tracker.ts`)**: status meter, `0600` output spilling with automatic pruning, and per-model/MCP/skill usage stats.

### Automation profiles

Use `piaduct/auto` with `router.automationMode: "api"` for API-only routines,
webhooks, and manual routine tests. With no `allowedProviders` entries, the
router uses `router.apiProvider` (default `google`). List additional API
providers in `allowedProviders` and use `blockedProviders` to veto a provider.
Retries, continuations, and delegates enforce the same policy. API-only
automation requires configured API credentials. A `[Routine:codex]` tag
cannot change that policy. Set `PIADUCT_AUTOMATION=1` when a launcher supplies
plain prompts without a routine or webhook envelope.

Profiles with `profileKind: "isolated"` or `"nda"` reject inherited environment
variables outside the platform baseline and their `envBindings` list.
Other profile kinds can opt in by declaring `envBindings`. List the variable
names the profile owns, such as `["GEMINI_API_KEY"]`, and supply their values
through the launcher environment.

The tool meter shares `toolResultMaxChars` across text and structured output
for each tool batch. It moves the largest blocks in each result to private
profile and session directories. Unchanged local reads can reuse an existing
spill reference. A potentially mutating tool clears those references.

## Attribution & License

- **Piaduct** is licensed under the **Apache License 2.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)).
- **Pi** (`@earendil-works/pi-coding-agent`) is created by Mario Zechner / Earendil Works and licensed under the **MIT License** ([upstream repository](https://github.com/earendil-works/pi)). Piaduct consumes Pi purely as an external `peerDependency` and extension host.

## Documentation & Community

- [docs/retry-policy.md](docs/retry-policy.md) — retry and failover precedence
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — module boundaries, host adapters, and design invariants
- [docs/ORCA-INTEGRATION.md](docs/ORCA-INTEGRATION.md) — native integration guide for Orca bots, approvals, Artesian compaction, and worker lifecycle
- [CONTRIBUTING.md](CONTRIBUTING.md) — PR workflow, `npm run ci`, and DCO sign-off (`git commit -s`)
- [SECURITY.md](SECURITY.md) — vulnerability reporting & credential boundaries

```bash
npm run ci   # unit tests + leak check + governance tests
```
