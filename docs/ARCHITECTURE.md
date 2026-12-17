<!-- SPDX-License-Identifier: Apache-2.0 -->

# Piaduct Architecture

## Design Invariants

1. **Zero-Bloat Pareto Core** (*HarnessTax* `arXiv:2612.05657`, *FreeHand* `arXiv:2612.02442`): keep Pi's `<1K`-token system prompt clean (`"!~/.agents/skills/**"`, deferred MCP schemas, zero extra prompt guidelines unless required by a host/mode).
2. **Cache Stability & Output Hygiene** (*Where the Tokens Go* `arXiv:2612.11850`): sticky model selection per turn/continuation via `pi.registerVirtualModel()`, single transient-transport retry before failover, bounded output truncation with `0600` spill cleanup.
3. **Single-Source Deterministic Gates**: command and external-tool safety runs in-process in `lib/shell-guard.ts` (`pi.on("tool_call")`) and shares the exact same engine with external harnesses via `piaduct guard --harness claude|codex`.
4. **Composable OS Platforms (`lib/platform/`) & Domain Modules (`lib/modules/`)**:
   - `lib/platform/` loads **only** the running OS adapter (`darwin`, `linux`, or `win32`) at startup (`getActivePlatform()`), keeping memory probes and OS-specific safety rules isolated per OS.
   - `lib/modules/` composes independent domain packs (`core`, `software-engineering`, `data-engineering`), keeping SQL/ClickHouse/YTsaurus analysis strictly inside `data-engineering` and Git/Kubernetes/GitHub guards inside `software-engineering`.
5. **Standalone Core, Modular Host Adapters (`lib/hosts/`)**: Orca and OpenBot integration logic (prompt envelope unwrapping, wake detection, scratchpad resolution, liveness hooks, compatibility fixes) lives behind `HostAdapter` in `lib/hosts/`. Setting `"hosts": []` runs Piaduct with zero host assumptions.
6. **Strict Contour & ToS Isolation**: corporate/personal policy JSON files live outside the repository under `~/.config/piaduct/profiles/<name>.json`. Consumer OAuth tiers stay blocked on autonomous wakes, automations, and corporate profiles.

## Module Layout

```text
bin/piaduct                   Profile launcher + `guard` / `skills` CLI router
extensions/
  index.ts                    Extension entrypoint
  router.ts                   Virtual model `piaduct/auto`, ToS turn classification, `/router`
  delegate.ts                 Bounded headless `delegate` tool & `/second-opinion`
  guardrails.ts               Provider/path/route/local-memory gates + nativeGuard UI prompts
  usage-tracker.ts            Token, cost, cache, MCP, skill, and command frequency stats (`/quota-usage`)
  budget-meter.ts             Compact live status bar, output spilling, stale scratch cleanup
  openbot-compat.ts           OpenBot empty-reply guard (active only when openbot host matches)
  pstack-roles.ts             `/piaduct-roles` overview command (software-engineering module)
lib/
  profile-config.ts           Overlay schema (`hosts`, `modules`, `readonlyUsers`), `${VAR}`/`~` expansion
  tool-name.ts                Uniform external tool identifier normalization (`mcp__*`, `server/tool`)
  platform/                   Single-OS adapters (`darwin.ts`, `linux.ts`, `win32.ts`, `index.ts`)
  modules/                    Domain packs (`core.ts`, `software-engineering.ts`, `data-engineering.ts`)
  hosts/                      Pluggable host adapters (`orca.ts`, `openbot.ts`, `index.ts`)
  shell-guard.ts              Modular command/path/overlay evaluator composing active OS + domain modules
  resource-guard.ts           OS-native memory/pressure/swap admission via `getActivePlatform()`
  i18n.ts + locales/          Localized guard/status strings (`en`, `ru`, user `localeDir` overlay)
  guard-cli.ts                `piaduct guard` stdin/stdout hook runner for Claude Code & Codex CLI
  skills-audit.ts             `piaduct skills audit|sync` HarnessTax auditor and symlink syncer
```

## Memory Lifecycle

Piaduct delegates session memory lifecycle (`session_start` anchor restore, `session_before_compact` checkpoint + optional dream, `session_compact` recovery) directly to the native Artesian Pi package (`aquifer-labs/artesian/plugins/artesian/pi`) so no duplicate hooks run.
