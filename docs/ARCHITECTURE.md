<!-- SPDX-License-Identifier: Apache-2.0 -->

# Piaduct Architecture RFC v0.1

## Design Invariants

1. **Zero-Bloat Pareto Core** (*HarnessTax* `arXiv:2612.05657`, *FreeHand* `arXiv:2612.02442`): do not inflate the base system prompt or preload unused MCP schemas. Only `memory.find` / `memory.store` (personal) or core search tools (corporate context hub) stay `direct`; all other MCP tools use `exposure: "deferred"`.
2. **Cache Stability & Output Hygiene** (*Where the Tokens Go* `arXiv:2612.11850`): keep system prompts static within a session, keep model selection sticky across tool continuations via `pi.registerVirtualModel()`, and spill huge tool outputs to temp files so prompt growth stays bounded.
3. **Code Gates Over Prompt Rules** (`arXiv:2612.09551`): safety, ToS provider isolation, and destructive command blocks execute deterministically in `pi.on("tool_call")`, never solely via prose in `AGENTS.md`.
4. **Strict Contour Separation**: personal and corporate overlays live strictly outside this repository (`~/.pi/profiles/<name>`, `~/.config/piaduct/profiles/<name>.json`, `~/.config/artesian/<name>.toml`).
5. **Strict ToS Compliance**:
   - Consumer `google-ai-ultra` OAuth (official Pi v1.9+ pilot, Unpaid Services terms) is permitted ONLY in `personal` profiles and hard-blocked in `corporate` profiles.
   - `openai-codex` OAuth is permitted within plan allowances.
   - Anthropic consumer OAuth (`claude` Pro/Max) is NEVER used inside third-party harnesses; use `ANTHROPIC_API_KEY` if API access is needed.
   - Local inference (LM Studio / llama.cpp) is ToS-free and private across all contours.

## Three-Layer Ecosystem

```text
OpenHavn (Visual Deck, Fleet Receipts, EvalRiver)
   ▲
Piaduct (Pi Core >=1.10.0 + Virtual Router + Guardrails + Meter + Profile Overlays)
   ▲
Artesian (Memory & Context Control Plane: Qdrant + Headgate ACC + Dreaming)
```
