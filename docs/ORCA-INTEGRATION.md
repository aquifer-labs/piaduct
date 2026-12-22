<!-- SPDX-License-Identifier: Apache-2.0 -->

# Integrating Piaduct with Orca

Piaduct works standalone in any terminal (`hosts: []`) and integrates 1:1 with **Orca** (`hosts: ["orca"]`) without modifying Piaduct's core extensions.

## 1. Profile Configuration for Orca Bots

Create an external profile overlay (e.g. `~/.config/piaduct/profiles/my-orca.json`):

```json
{
  "profileName": "my-orca",
  "profileKind": "personal",
  "hosts": ["orca"],
  "modules": ["core", "software-engineering", "data-engineering"],
  "locale": "en",
  "allowedProviders": ["google-ai-ultra", "google", "openai-codex", "lmstudio"],
  "router": {
    "defaultMode": "google",
    "autonomousWakeMode": "codex",
    "automationMode": "api",
    "primaryProvider": "google-ai-ultra",
    "primaryOrchestratorModel": "gemini-4-neon",
    "primaryDailyModel": "gemini-4-helium",
    "primaryFastModel": "gemini-3.5-flash-lite",
    "apiProvider": "google",
    "apiDailyModel": "gemini-4-helium",
    "workerProvider": "openai-codex",
    "workerModel": "gpt-6.2-sol",
    "workerStructuredModel": "gpt-6.1-terra",
    "workerFastModel": "gpt-6-luna"
  },
  "nativeGuard": {
    "enabled": true,
    "askBehavior": "select",
    "readonlyUsers": {
      "clickhouse-client": ["readonly_user"]
    },
    "onceOnlyPatterns": ["git-push-dev-branch", "git-push-existing"],
    "rulesFiles": ["~/.config/piaduct/rules/local-rules.json"]
  },
  "maxConcurrentDelegates": 3
}
```

## 2. How `lib/hosts/orca.ts` Integrates

When `"hosts": ["orca"]` (or auto-detected) is active:

1. **ToS-Safe Turn Routing (`router.ts` + `lib/hosts/orca.ts`)**:
   - Strips Orca system headers (`[Orca: N messages]`, `[Orca: first run]`, `[Orca sent this automation run.]`, `[Your SOUL.md was updated; ...]`, `[Your ... changed outside this chat]`) and detects inter-bot agent mail (`──── From: ... ────`), dispatched worker prompts, wait-timer wakes, `Tidy-up:`, and `Look around:`.
   - Routes interactive human turns to your interactive provider (`google-ai-ultra`) and routes autonomous wakes / scheduled routines to Codex (`autonomousWakeMode`) or Paid API (`automationMode` / `[Routine:api]`) — failing closed if a consumer OAuth provider would run unattended.
   - Injects `AUTONOMOUS_WAKE_GUIDELINE` on `autonomous_wake` turns (never on human turns or subagents) so background wakes stay inside the agreed scope, avoid invented preflight receipts/sub-gates, and include the concise verdict directly in chat when closing an owner-requested check.
2. **Scratchpad Containment (`lib/shell-guard.ts`)**:
   - Automatically trusts `ORCA_CHAT_SCRATCH_DIR` and `ORCA_SESSION_ID` temp paths for `rm -rf` / cleanup commands inside a bot's scratchpad while still asking before deleting outside paths.
3. **Native Orca Approval Cards (`extensions/guardrails.ts`)**:
   - With `nativeGuard.askBehavior: "select"`, localized approval choices (`Allow once`, `Allow <rule> for this run`, `Deny`) surface natively inside Orca's Pi chat confirmation widget (`ctx.ui.select`).
4. **Delegate Liveness (`@agegr/pi-web/session-liveness/v1`)**:
   - While `delegate` or `/second-opinion` subagents are running, `orcaHostAdapter.registerLiveness()` marks the bot session active so Orca does not reap long-running delegated turns prematurely.

## 3. Artesian Lossless Compaction, SQLite WAL State & Scoped Anchors

Pair Piaduct with `@aquifer-labs/artesian` (`plugins/artesian/pi`) and export in your Pi launcher wrapper:

```bash
export ARTESIAN_CONFIG="$HOME/.config/artesian/my-profile.toml"
export ARTESIAN_ANCHOR_ROOT="$HOME/.local/state/artesian/anchors"
export ARTESIAN_STATE_DB="$HOME/.local/state/artesian/pi-state.sqlite"
export ARTESIAN_DREAM_ON_COMPACT=1
export ARTESIAN_DREAM_KEEP=5
export ARTESIAN_DREAM_COOLDOWN_SEC=1800
export ARTESIAN_PI_MAX_PREV_SUMMARY_CHARS=6000
```

Each Orca bot writes its hot anchor and compaction log to the multi-process-safe SQLite WAL store (`ARTESIAN_STATE_DB`) and syncs checkpoints asynchronously to Qdrant **once per compaction** (after distillation in `session_compact`) through a persistent `sync_outbox`. Starting in Artesian `v0.5.27`:

- `session_start` injects `artesian-session-anchor` only on empty `startup` sessions (never on `resume` or non-empty branches, preserving prompt caches).
- `isNonAnchorPrompt` ignores background `Tidy-up`, automation, and watchdog prompts so they never overwrite the active human task anchor.
- `session_before_compact` strips ephemeral scratch/temp paths, removes synthetic `artesian-session-anchor` / `artesian-compaction-recovery` self-echo messages from `messagesToSummarize`, and bounds `previousSummary` (dropping stale `## Blocked` sections first when over budget).
- `session_compact` does not echo a duplicate summary after Pi's own compaction entry (opt in with `ARTESIAN_PI_EMIT_COMPACTION_ECHO=1`), and `aquifer` excludes `artesian-session` checkpoints from `memory.find` / `memory.context` by default unless `scope=session`, `session_id`, `tags=["artesian-session"]`, or `session:*` `node_id` is passed.

## 4. Shared Codex Worker Guardrails (`piaduct guard`)

When an Orca coordinator spawns supervised Codex workers (`orca orchestration worker-start`), point `~/.codex/hooks.json` `PreToolUse` at:

```bash
piaduct guard --harness codex --profile my-orca
```

Codex CLI then uses the exact same `lib/shell-guard.ts` ruleset and local rule overlays as your Pi bots, returning `permissionDecision: "deny"` on unsafe actions so headless workers cannot bypass approvals.

## 5. Worker Release, Side-Chat Auto-Close & Cleanup Hygiene

Orca's native `bot-finished-chat-close` engine has two auto-close paths for non-Home side chats (`--chat new`):

- **`why: "task"` (immediate):** fires on turn finish / item close ONLY when the side chat owns at least one local `orca bot item` belonging to that bot and all items in that chat are `done` or `canceled` (with no owed replies, active workers, or newer human input). Closing the chat removes it from the active sidebar and `orca bot chats` while preserving full history under `--all`. Home Chat never auto-closes.
- **`why: "quiet"` (7-day fallback):** applies to item-less side chats (swept every 24h after 7 idle days).

To prevent sidebar and worktree buildup natively (without touching Orca's SQLite DB):

1. **Reuse before `--chat new`:** omit `--chat` for quick 1-turn lookups (lands in Home Chat); run `orca bot chats --bot <name>` first and reuse `--chat <id>` for the same ticket, incident, or PR/MR. Reserve `--chat new` strictly for genuinely concurrent multi-step workstreams.
2. **Track & close side-chat items:** specialists receiving a bounded job in a non-Home side chat should create one local item (`orca bot item add --title '<subject>' --status in-progress --done-means '<one-line>'`) and mark it done (`orca bot item done <id> --note '<result>'`) right after sending the final reply (or leave it `needs-you` if the owner still needs to review it). Never create disposable items in Home Chat.
3. **Release settled workers:** `orca workspace cleanup` keeps worktrees if an orchestration dispatch remains in `terminalState: "retained"`. After verifying a worker's result, coordinators should run:

```bash
orca orchestration worker-release --dispatch <dispatchId>
```

4. **Workspace Cleanup UI settings (`Settings -> Workspaces -> Workspace cleanup`):** set `Keep workspaces with` to `Uncommitted changes` (so gitignored build artifacts like `target/` or lockfiles do not pin finished worktrees indefinitely while uncommitted/unpushed work stays protected), and enable `Inactive` (e.g. `7` days) if you use non-GitHub git hosts where Orca's PR cache cannot detect merged branches. Manual deletion of historical chats (`Delete chat` context menu, optional `Don't ask again`) is intentionally owner-only in Orca's UI.

Keep bot `SOUL.md` `Needs you` prompts concise: post a 3–5 line summary + numbered options in chat alongside `orca bot item set --status needs-you --ask ...` so owners can answer inline without opening the right-hand item drawer on every decision.

## 6. Inline Choices (`ask_user_question`) vs Async Item Gates

- During **interactive human turns**, Piaduct registers the `ask_user_question` tool (`extensions/ask-user.ts`), which calls `ctx.ui.select(...)` so clickable options render directly inline inside Orca's chat feed. When optional `itemId` is passed, Piaduct automatically (fail-open) appends the chosen decision as an audit comment on the matching Orca item (`orca bot item comment <id> --text ...`).
- During **autonomous wakes or headless turns**, `ask_user_question` returns `{ answered: false, mode: "async_required" }` without blocking — fall back to Orca's async item gate (`orca bot item set <id> --status needs-you --comment '...' --ask '...' --option '...'`) plus a 2–3 line chat summary pointing to the clickable `Needs you` card.

## 7. Preventing Idle-Item Watchdog Loops

Orca wakes coordinators whenever an item stays `in-progress` with no linked live `dispatch:<id>` worker. To avoid redundant bot pings and premature escalations:

- When handing work to another bot (before a worker is linked), immediately set `--status waiting --note 'Waiting on bot:<Name>'`.
- Move the item back to `in-progress` once the specialist links its worker via `--item <n>` / `orca bot item link <n> dispatch:<id>`.
- If an idle-item watchdog wakes a coordinator while a bot reply is already pending, set `--status waiting` and answer `NO_REPLY`.

## 8. Unified OS-Native Resource Checks (`piaduct resources`)

Use `piaduct resources --check` as the single source of truth for laptop RAM/swap admission (never layer ad-hoc `30%` thresholds on top):

- **Heavy builds / JVM / reviews**: `piaduct resources --check --mode heavy --json` (uses `kern.memorystatus_level >= 15%`, `>= 25%` above 16 GiB swap, XNU `pressure_level < 4`, and a short zero-`Swapouts` stability window when `pressure_level === 2` or swap > 1 GiB).
- **Lightweight model workers**: `piaduct resources --check --mode worker --json` (fast single-shot check: `>= 10%` free, `pressure_level < 4`, `< 12 GiB` agent RSS).
