// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  resolveHostAdapters,
  unwrapOpenBotEnvelope,
  unwrapOrcaEnvelope,
} from "../lib/hosts/index.ts";
import {
  expandEnvAndHome,
  isProviderAllowed,
  type PiaductProfileConfig,
  type RouterMode,
} from "../lib/profile-config.ts";
import {
  annotateGoogleInteractionsRetryableError,
  annotateQuotaFailoverError,
  annotateRetryableStreamError,
  classifyAssistantError,
  classifyQuotaFailure,
  isGoogleInteractionsStreamFailure,
  isProviderQuotaExhaustedError,
  isProviderStreamFailure,
  isTransientTransportError,
} from "../lib/retry-policy.ts";

export {
  annotateGoogleInteractionsRetryableError,
  annotateQuotaFailoverError,
  annotateRetryableStreamError,
  classifyAssistantError,
  classifyQuotaFailure,
  isGoogleInteractionsStreamFailure,
  isProviderQuotaExhaustedError,
  isProviderStreamFailure,
  isTransientTransportError,
  unwrapOpenBotEnvelope,
  unwrapOrcaEnvelope,
};

export interface ProviderCooldownEntry {
  until: number;
  kind: "quota" | "rate_limit";
  reason: string;
}

const DEFAULT_QUOTA_COOLDOWN_MINUTES = 360;
const DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES = 15;

function resolveCooldownStatePath(config: PiaductProfileConfig): string | null {
  if (process.env.PIADUCT_DISABLE_COOLDOWN_DISK === "1") return null;
  const configured = config.router?.cooldownStatePath;
  if (configured === "") return null;
  if (typeof configured === "string" && configured.trim()) {
    return expandEnvAndHome(configured.trim()).value;
  }
  const safeProfile = config.profileName.replace(/[^A-Za-z0-9._-]+/g, "_");
  return path.join(os.homedir(), ".local", "state", "piaduct", `provider-cooldowns-${safeProfile}.json`);
}

function createProviderCooldownStore(config: PiaductProfileConfig) {
  const memory = new Map<string, ProviderCooldownEntry>();

  const loadAndPrune = (now = Date.now()): Map<string, ProviderCooldownEntry> => {
    const filePath = resolveCooldownStatePath(config);
    if (filePath) {
      try {
        if (fs.existsSync(filePath)) {
          const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, ProviderCooldownEntry>;
          if (raw && typeof raw === "object") {
            for (const [provider, entry] of Object.entries(raw)) {
              if (
                entry &&
                typeof entry.until === "number" &&
                (entry.kind === "quota" || entry.kind === "rate_limit") &&
                entry.until > now
              ) {
                const existing = memory.get(provider);
                if (!existing || entry.until > existing.until) {
                  memory.set(provider, entry);
                }
              }
            }
          }
        }
      } catch {
        // Fail-open on corrupt or unreadable cooldown state files.
      }
    }
    for (const [provider, entry] of memory.entries()) {
      if (entry.until <= now) memory.delete(provider);
    }
    return memory;
  };

  const persist = () => {
    const filePath = resolveCooldownStatePath(config);
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const obj: Record<string, ProviderCooldownEntry> = {};
      for (const [k, v] of memory.entries()) obj[k] = v;
      fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // Fail-open if state directory is not writable.
    }
  };

  return {
    active(now = Date.now()): Set<string> {
      return new Set(loadAndPrune(now).keys());
    },
    entries(now = Date.now()): Array<[string, ProviderCooldownEntry]> {
      return Array.from(loadAndPrune(now).entries());
    },
    record(
      provider: string,
      kind: "quota" | "rate_limit",
      reason: string,
      now = Date.now(),
    ): number {
      loadAndPrune(now);
      const mins =
        kind === "quota"
          ? Math.max(1, config.router?.quotaCooldownMinutes ?? DEFAULT_QUOTA_COOLDOWN_MINUTES)
          : Math.max(1, config.router?.rateLimitCooldownMinutes ?? DEFAULT_RATE_LIMIT_COOLDOWN_MINUTES);
      memory.set(provider, {
        until: now + mins * 60_000,
        kind,
        reason: reason.slice(0, 240),
      });
      persist();
      return mins;
    },
    clear() {
      memory.clear();
      const filePath = resolveCooldownStatePath(config);
      if (filePath) {
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {
          // Fail-open.
        }
      }
    },
  };
}

export interface CandidateSpec {
  provider: string;
  modelId: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export interface RouteCandidateResult {
  provider: string;
  modelId: string;
  thinkingLevel: CandidateSpec["thinkingLevel"];
  model: unknown;
  nextTransientRetryKey?: string | null;
  nextTransientRetryCount?: number;
}

export interface MinimalModelRegistry {
  find(provider: string, modelId: string): unknown | undefined;
  hasConfiguredAuth?(model: any): boolean;
  isUsingOAuth?(model: any): boolean;
  getAll?(): Array<{ provider: string; id: string }>;
  getAvailable?(): Array<{ provider: string; id: string }>;
}

export interface TriageDecision {
  effort?: "low" | "medium" | "high";
  prefer?: "google" | "codex";
}

export type TurnSource =
  | "human"
  | "autonomous_wake"
  | "automation"
  | "automation_api"
  | "automation_codex";

const VALID_MODES: readonly RouterMode[] = [
  "google",
  "api",
  "hybrid",
  "codex",
  "orchestrator",
  "judge",
  "local",
];
const PERSISTENT_MODES: readonly RouterMode[] = [
  "google",
  "api",
  "hybrid",
  "codex",
  "orchestrator",
  "local",
];

export function normalizeRouterMode(raw: string | undefined): RouterMode | undefined {
  const v = (raw || "").trim().toLowerCase();
  return (VALID_MODES as readonly string[]).includes(v) ? (v as RouterMode) : undefined;
}

const GENERIC_WAKE_PATTERNS: readonly RegExp[] = [
  /^(?:─{3,}|-{3,})\s*From:\s*\S+/i,
  /^Tidy-up:\s*tidy your memory\b/i,
  /^Look around:\s*find what is waiting on your owner\b/i,
];
const GENERIC_AUTOMATION_PREFIX_RE = /^\[(?:Routine|Automation|Scheduled run|Webhook|Cron)\b/i;

function extractInlineDirectiveWindow(trimmed: string): string {
  const head = trimmed.slice(0, 800);
  const taskMarker = "--- routine task ---";
  const idx = trimmed.indexOf(taskMarker);
  if (idx !== -1) {
    const afterTask = trimmed.slice(idx + taskMarker.length, idx + taskMarker.length + 800);
    return `${head}\n${afterTask}`;
  }
  return head;
}

/** Classify whether a turn originated from a live human, an autonomous inter-bot wake, or an automation/routine. */
export function classifyTurnSource(
  prompt: string | undefined,
  env: Record<string, string | undefined> = process.env,
  config?: Pick<PiaductProfileConfig, "hosts">,
): TurnSource {
  const adapters = resolveHostAdapters(config);
  let text = (prompt || "").trimStart();
  const hostResults = new Map<string, ReturnType<NonNullable<(typeof adapters)[number]["unwrapPrompt"]>>>();

  for (const adapter of adapters) {
    if (!text || !adapter.unwrapPrompt) continue;
    const unwrapped = adapter.unwrapPrompt(text);
    hostResults.set(adapter.id, unwrapped);
    text = unwrapped.text;
  }

  const trimmed = text.trimStart();
  if (trimmed) {
    if (adapters.some((a) => a.isUtilityPrompt?.(trimmed))) {
      return env.PIADUCT_AUTOMATION === "1" ? "automation" : "autonomous_wake";
    }
    const window = extractInlineDirectiveWindow(trimmed);
    if (/^\s*\[(?:Routine|Automation):api\]/im.test(window)) return "automation_api";
    if (/^\s*\[(?:Routine|Automation):codex\]/im.test(window)) return "automation_codex";
  }

  if (env.PIADUCT_AUTOMATION === "1") return "automation";

  for (const adapter of adapters) {
    const unwrapped = hostResults.get(adapter.id) ?? { text: trimmed };
    const classified = adapter.classifyTurn?.(prompt || "", { ...unwrapped, text: trimmed });
    if (classified === "automation" || classified === "human") return classified;
    if (classified === "autonomous_wake") return "autonomous_wake";
  }

  if (GENERIC_AUTOMATION_PREFIX_RE.test(trimmed)) {
    return "automation";
  }
  if (
    env.PIADUCT_AUTONOMOUS_WAKE === "1" ||
    (trimmed && GENERIC_WAKE_PATTERNS.some((re) => re.test(trimmed)))
  ) {
    return "autonomous_wake";
  }
  return "human";
}

/** Detect autonomous inter-bot / item / worker / routine wake envelopes so they can route to a ToS-safe provider. */
export function isAutonomousWakePrompt(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return classifyTurnSource(prompt, {}) !== "human";
}

/** Resolve both the effective router mode and classified turn source for the current turn. */
export function resolveTurnRouteDecision(params: {
  activeMode: RouterMode;
  prompt?: string;
  config: PiaductProfileConfig;
  env?: Record<string, string | undefined>;
}): { mode: RouterMode; turnSource: TurnSource } {
  const turnSource = classifyTurnSource(params.prompt, params.env, params.config);
  const wakeMode = normalizeRouterMode(params.config.router?.autonomousWakeMode);
  const autoMode = normalizeRouterMode(params.config.router?.automationMode) ?? wakeMode;

  if (isApiOnlyTurn(params.config, turnSource, params.activeMode)) {
    return { mode: "api", turnSource };
  }
  if (turnSource === "automation_codex") {
    return { mode: "codex", turnSource };
  }
  if (turnSource === "automation") {
    return { mode: autoMode ?? params.activeMode, turnSource };
  }
  if (
    turnSource === "autonomous_wake" &&
    wakeMode &&
    params.activeMode !== "judge" &&
    params.activeMode !== "local"
  ) {
    return { mode: wakeMode, turnSource };
  }
  return { mode: params.activeMode, turnSource };
}

/** Resolve the effective router mode for this turn, honoring `autonomousWakeMode` and `automationMode`. */
export function resolveTurnRouteMode(params: {
  activeMode: RouterMode;
  prompt?: string;
  config: PiaductProfileConfig;
  env?: Record<string, string | undefined>;
}): RouterMode {
  return resolveTurnRouteDecision(params).mode;
}

/** Human-readable label for `piaduct/auto` showing whether it targets Paid API or subscriptions. */
export function formatAutoModelName(config: PiaductProfileConfig): string {
  const primary = config.router?.primaryProvider;
  const worker = config.router?.workerProvider;
  const autoMode = normalizeRouterMode(config.router?.automationMode);
  if (primary === "google" && worker === "google") {
    return `[Auto] Piaduct (API · ${config.profileName})`;
  }
  if (primary === "google-ai-ultra" && worker === "openai-codex") {
    if (autoMode === "api") {
      return `[Auto] Piaduct (Ultra+Codex+API · ${config.profileName})`;
    }
    return `[Auto] Piaduct (Ultra+Codex · ${config.profileName})`;
  }
  return `[Auto] Piaduct (${config.profileName})`;
}

/** Parse a compact JSON or plain-word triage response into an effort/prefer hint. */
export function parseTriageDecision(raw: string | undefined): TriageDecision | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const effort =
        parsed.effort === "low" || parsed.effort === "medium" || parsed.effort === "high"
          ? parsed.effort
          : undefined;
      const prefer =
        parsed.prefer === "google" || parsed.prefer === "codex" ? parsed.prefer : undefined;
      if (effort || prefer) return { effort, prefer };
    } catch {
      // Fall through to plain-word fallback.
    }
  }
  const lower = trimmed.toLowerCase();
  if (lower === "low" || lower === "medium" || lower === "high") {
    return { effort: lower };
  }
  return undefined;
}

function extractLastUserPrompt(messages: readonly any[] | undefined): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content.trim();
    if (Array.isArray(m.content)) {
      return m.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n")
        .trim();
    }
  }
  return "";
}

/**
 * Optional ultra-fast local triage hook (e.g. Gemma 4 MLX on LM Studio).
 * Strictly fail-open: any network error, timeout, or parse failure returns undefined.
 */
export async function runLocalTriage(params: {
  prompt: string;
  config: PiaductProfileConfig;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<TriageDecision | undefined> {
  const r = params.config.router || {};
  if (!r.triageEnabled || !params.prompt) return undefined;

  const baseUrl = (r.triageBaseUrl || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
  const model = r.triageModel || r.localModel || "qwen3.5-9b";
  const timeoutMs = Math.min(Math.max(Number(r.triageTimeoutMs || 1200), 200), 5000);
  const apiKeyEnv = r.triageApiKeyEnv || "LMSTUDIO_API_KEY";
  const apiKey = process.env[apiKeyEnv]?.trim();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onParentAbort = () => controller.abort();
  params.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const fetchFn = params.fetchImpl || fetch;
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 32,
        messages: [
          {
            role: "system",
            content:
              'Classify coding prompt complexity. Reply ONLY JSON: {"effort":"low"|"medium"|"high","prefer":"google"|"codex"}. ' +
              "low=simple lookup/typo; medium=focused implementation; high=architecture/debugging/multi-file.",
          },
          { role: "user", content: params.prompt.slice(0, 1200) },
        ],
      }),
    });
    if (!res.ok) return undefined;
    const payload = (await res.json()) as any;
    const content = payload?.choices?.[0]?.message?.content;
    return typeof content === "string" ? parseTriageDecision(content) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** Build ordered candidate list for the active mode and requested virtual thinking level. */
export function buildCandidates(
  mode: RouterMode,
  virtualThinking: string | undefined,
  config: PiaductProfileConfig,
): CandidateSpec[] {
  const r = config.router || {};
  const googleProvider = r.primaryProvider || "google-ai-ultra";
  const gNeon = r.primaryOrchestratorModel || r.primaryHeavyModel || "gemini-4-neon";
  const gHelium = r.primaryDailyModel || "gemini-4-helium";
  const gFast = r.primaryFastModel || "gemini-3.5-flash-lite";

  const workerProvider = r.workerProvider || "openai-codex";
  const wSol = r.workerModel || "gpt-6.2-sol";
  const wTerra = r.workerStructuredModel || "gpt-6.1-terra";
  const wLuna = r.workerFastModel || "gpt-6-luna";

  const apiProvider = r.apiProvider || "google";
  const aHeavy = r.apiHeavyModel || gNeon;
  const aDaily = r.apiDailyModel || gHelium;
  const aFast = r.apiFastModel || gFast;

  const judgeProvider = r.judgeProvider || workerProvider;
  const judgeAstra = r.judgeModel || "gpt-6.3-astra";

  const localProvider = r.localProvider || "lmstudio";
  const localModel = r.localModel || "qwen3.5-9b";

  const level = (virtualThinking || "high").toLowerCase();

  if (mode === "local") {
    return [{ provider: localProvider, modelId: localModel, thinkingLevel: "off" }];
  }

  if (mode === "api") {
    if (level === "low") {
      return [
        { provider: apiProvider, modelId: aFast, thinkingLevel: "low" },
        { provider: apiProvider, modelId: aDaily, thinkingLevel: "low" },
        { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    if (level === "medium") {
      return [
        { provider: apiProvider, modelId: aDaily, thinkingLevel: "high" },
        { provider: apiProvider, modelId: aHeavy, thinkingLevel: "medium" },
        { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "medium" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    return [
      { provider: apiProvider, modelId: aHeavy, thinkingLevel: "high" },
      { provider: apiProvider, modelId: aDaily, thinkingLevel: "high" },
      { provider: workerProvider, modelId: wSol, thinkingLevel: level === "xhigh" ? "xhigh" : "high" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  // Manual-only judge / deep research tier (never auto-selected in other modes).
  if (mode === "judge") {
    const judgeThinking: CandidateSpec["thinkingLevel"] = level === "xhigh" ? "xhigh" : "high";
    return [
      { provider: judgeProvider, modelId: judgeAstra, thinkingLevel: judgeThinking },
      { provider: googleProvider, modelId: gNeon, thinkingLevel: "high" },
      { provider: workerProvider, modelId: wSol, thinkingLevel: judgeThinking },
    ];
  }

  if (mode === "codex") {
    if (level === "xhigh") {
      const list: CandidateSpec[] = [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "xhigh" },
      ];
      if (wTerra !== wSol) {
        list.push({ provider: workerProvider, modelId: wTerra, thinkingLevel: "high" });
      }
      list.push({ provider: localProvider, modelId: localModel, thinkingLevel: "off" });
      return list;
    }
    if (level === "high") {
      const list: CandidateSpec[] = [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
      ];
      if (wTerra !== wSol) {
        list.push({ provider: workerProvider, modelId: wTerra, thinkingLevel: "high" });
      }
      list.push({ provider: localProvider, modelId: localModel, thinkingLevel: "off" });
      return list;
    }
    if (level === "medium") {
      const wStructuredThink = r.workerStructuredThinking || "high";
      const list: CandidateSpec[] = [
        { provider: workerProvider, modelId: wTerra, thinkingLevel: wStructuredThink },
      ];
      if (wSol !== wTerra) {
        list.push({ provider: workerProvider, modelId: wSol, thinkingLevel: "medium" });
      }
      list.push(
        { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      );
      return list;
    }
    return [
      { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "low" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  if (mode === "hybrid") {
    if (level === "xhigh" || level === "high") {
      const codexThink: CandidateSpec["thinkingLevel"] = level === "xhigh" ? "xhigh" : "high";
      return [
        { provider: googleProvider, modelId: gNeon, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wSol, thinkingLevel: codexThink },
        { provider: googleProvider, modelId: gHelium, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    if (level === "medium") {
      return [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
        { provider: googleProvider, modelId: gHelium, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    return [
      { provider: googleProvider, modelId: gHelium, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  // Default: "google" (Neon High orchestrator/hard tasks, Helium High daily driver, Flash-Lite triage, Codex executor failover)
  if (level === "low") {
    return [
      { provider: googleProvider, modelId: gFast, thinkingLevel: "low" },
      { provider: googleProvider, modelId: gHelium, thinkingLevel: "low" },
      { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  if (level === "medium") {
    return [
      { provider: googleProvider, modelId: gHelium, thinkingLevel: "high" },
      { provider: googleProvider, modelId: gNeon, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  return [
    { provider: googleProvider, modelId: gNeon, thinkingLevel: "high" },
    { provider: googleProvider, modelId: gHelium, thinkingLevel: "high" },
    { provider: workerProvider, modelId: wSol, thinkingLevel: level === "xhigh" ? "xhigh" : "high" },
    { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
    { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
  ];
}

export function isApiOnlyTurn(
  config: PiaductProfileConfig,
  source: TurnSource,
  mode?: RouterMode,
): boolean {
  if (source === "human") return false;
  if (source === "autonomous_wake") {
    return (mode ?? config.router?.autonomousWakeMode) === "api";
  }
  return source === "automation_api" ||
    (config.router?.automationMode ?? config.router?.autonomousWakeMode ?? mode) === "api";
}

export function isTurnProviderAllowed(
  provider: string,
  config: PiaductProfileConfig,
  source: TurnSource,
  apiOnly: boolean,
): ReturnType<typeof isProviderAllowed> {
  const id = provider.trim().toLowerCase();
  if (source !== "human" && ["google-ai-ultra", "antigravity", ...(config.router?.consumerOAuthProviders || [])]
    .some((name) => name.trim().toLowerCase() === id)) {
    return { allowed: false, reason: `Piaduct ToS guard: consumer provider "${provider}" is blocked for ${source}.` };
  }
  if (apiOnly && (id === "openai-codex" ||
    (!config.allowedProviders?.some((name) => name.trim()) &&
      id !== (config.router?.apiProvider || "google").trim().toLowerCase()))) {
    return { allowed: false, reason: `Provider "${provider}" is blocked for API-only automation.` };
  }
  return isProviderAllowed(provider, config);
}

export function modelHasAuth(
  registry: MinimalModelRegistry,
  model: any,
  source: TurnSource,
  apiOnly: boolean,
): boolean {
  if (model.provider === "piaduct" || (apiOnly && registry.isUsingOAuth?.(model))) return false;
  return registry.hasConfiguredAuth?.(model) ??
    registry.getAvailable?.().some((available) => available.provider === model.provider && available.id === model.id) ??
    (source === "human");
}

/** Pure route selector shared between extension runtime and unit tests. */
export function selectRoute(params: {
  mode: RouterMode;
  reason: string;
  turnSource?: TurnSource;
  virtualThinking?: string;
  previous?: { model: { provider?: string; id?: string }; thinkingLevel?: string };
  failed?: { model: { provider?: string; id?: string }; thinkingLevel?: string; message?: { errorMessage?: string } };
  failedErrorMessage?: string;
  previousTransientRetryKey?: string | null;
  previousTransientRetryCount?: number;
  previousFailedModels?: readonly string[];
  cooledDownProviders?: ReadonlySet<string>;
  registry: MinimalModelRegistry;
  config: PiaductProfileConfig;
}): RouteCandidateResult {
  const {
    mode,
    reason,
    turnSource = "human",
    virtualThinking,
    previous,
    failed,
    failedErrorMessage,
    previousTransientRetryKey = null,
    previousTransientRetryCount,
    previousFailedModels,
    cooledDownProviders,
    registry,
    config,
  } = params;
  const judgeModel = config.router?.judgeModel || "gpt-6.3-astra";

  const errMsg = failedErrorMessage ?? failed?.message?.errorMessage;
  if (reason === "retry" && classifyAssistantError(errMsg) === "compaction_livelock") {
    throw new Error("compaction_livelock");
  }
  const apiOnly = isApiOnlyTurn(config, turnSource, mode);
  const providerAllowed = (provider: string) => isTurnProviderAllowed(provider, config, turnSource, apiOnly).allowed;
  const hasAuth = (model: unknown) => modelHasAuth(registry, model, turnSource, apiOnly);

  // 1. Preserve prompt cache during tool-loop continuations if previous physical model is still permitted and not in cooldown.
  if (reason !== "user" && reason !== "retry" && previous?.model?.provider) {
    const prevAllowed = providerAllowed(previous.model.provider);
    if (
      prevAllowed &&
      !cooledDownProviders?.has(previous.model.provider) &&
      hasAuth(previous.model)
    ) {
      return {
        provider: previous.model.provider,
        modelId: previous.model.id || "",
        thinkingLevel: (previous.thinkingLevel as CandidateSpec["thinkingLevel"]) || "medium",
        model: previous.model,
        nextTransientRetryKey: null,
        nextTransientRetryCount: 0,
      };
    }
  }

  const candidates = buildCandidates(apiOnly ? "api" : mode, virtualThinking, config);
  const failedKey = failed?.model ? `${failed.model.provider}/${failed.model.id}` : null;
  const failedProvider = failed?.model?.provider || null;
  const failedSet = new Set<string>(previousFailedModels || []);
  if (reason === "retry" && failedKey) {
    failedSet.add(failedKey);
  }

  const tryList = (opts: {
    skipFailed: boolean;
    skipFailedProvider?: boolean;
    skipCooledDown?: boolean;
  }): RouteCandidateResult | undefined => {
    for (const c of candidates) {
      const key = `${c.provider}/${c.modelId}`;
      if (opts.skipFailed && failedSet.has(key)) {
        continue;
      }
      if (opts.skipFailedProvider && failedProvider && c.provider === failedProvider) {
        continue;
      }
      if (opts.skipCooledDown && cooledDownProviders?.has(c.provider)) {
        continue;
      }
      if (!providerAllowed(c.provider)) {
        continue;
      }
      const found = registry.find(c.provider, c.modelId);
      if (found && hasAuth(found)) {
        return {
          provider: c.provider,
          modelId: c.modelId,
          thinkingLevel: c.thinkingLevel,
          model: found,
        };
      }
    }
    return undefined;
  };

  // Retry the same compliant model up to `maxSameModelTransientRetries` (default 3) on transient
  // network/TLS/timeout drops to protect prompt caches across short cellular/Wi-Fi handoffs before failing over.
  const maxSameModelRetries = Math.min(10, Math.max(0, config.router?.maxSameModelTransientRetries ?? 3));
  const isTransient = reason === "retry" && Boolean(failedKey) && isTransientTransportError(errMsg);
  const prevCount =
    failedKey && previousTransientRetryKey === failedKey ? (previousTransientRetryCount ?? 1) : 0;
  const retrySameModel = isTransient && prevCount < maxSameModelRetries;

  if (retrySameModel) {
    const pickedTransient =
      tryList({ skipFailed: false, skipCooledDown: true }) ??
      tryList({ skipFailed: false, skipCooledDown: false });
    if (pickedTransient) {
      const pickedKey = `${pickedTransient.provider}/${pickedTransient.modelId}`;
      const keptSame = pickedKey === failedKey;
      return {
        ...pickedTransient,
        nextTransientRetryKey: keptSame ? failedKey : null,
        nextTransientRetryCount: keptSame ? prevCount + 1 : 0,
      };
    }
  }

  // On mid-turn provider stream or quota/rate-limit failures, prefer another compliant non-cooled-down provider first.
  const isStreamFailure =
    reason === "retry" && Boolean(failedKey) && isProviderStreamFailure(errMsg);
  const isQuotaFail =
    reason === "retry" && Boolean(failedKey) && isProviderQuotaExhaustedError(errMsg);
  const preferOtherProvider = isStreamFailure || isQuotaFail;
  const picked =
    reason === "retry"
      ? (preferOtherProvider
          ? tryList({ skipFailed: true, skipFailedProvider: true, skipCooledDown: true }) ??
            tryList({ skipFailed: true, skipCooledDown: true }) ??
            tryList({ skipFailed: true, skipFailedProvider: true, skipCooledDown: false }) ??
            tryList({ skipFailed: true, skipCooledDown: false })
          : tryList({ skipFailed: true, skipCooledDown: true }) ??
            tryList({ skipFailed: true, skipCooledDown: false })) ??
        tryList({ skipFailed: false, skipCooledDown: false })
      : tryList({ skipFailed: false, skipCooledDown: true }) ??
        tryList({ skipFailed: false, skipCooledDown: false });
  if (picked) {
    return {
      ...picked,
      nextTransientRetryKey: null,
      nextTransientRetryCount: 0,
    };
  }

  // Last resort: pick any authenticated & policy-allowed model EXCEPT the manual-only judge model
  // (preferring non-cooled-down providers and skipping failed models first).
  if (typeof registry.getAvailable === "function") {
    for (const [skipFailedInFallback, skipCooledInFallback] of [
      [true, true],
      [true, false],
      [false, false],
    ] as const) {
      for (const m of registry.getAvailable()) {
        if ((apiOnly || mode !== "judge") && m.id === judgeModel) {
          continue;
        }
        if (skipFailedInFallback && failedSet.has(`${m.provider}/${m.id}`)) {
          continue;
        }
        if (skipCooledInFallback && cooledDownProviders?.has(m.provider)) {
          continue;
        }
        if (providerAllowed(m.provider) && hasAuth(m)) {
          return {
            provider: m.provider,
            modelId: m.id,
            thinkingLevel: "medium",
            model: m,
            nextTransientRetryKey: null,
            nextTransientRetryCount: 0,
          };
        }
      }
    }
  }

  throw new Error(
    `Piaduct router (${config.profileName}/${mode}): no authenticated policy-compliant model found for turnSource=${turnSource}. Configure credentials for a permitted provider.`,
  );
}

export function resolvePersistedRouterMode(
  entries: readonly any[] | undefined,
  fallback: RouterMode,
): RouterMode {
  if (!Array.isArray(entries)) return fallback;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "custom" && entry?.customType === "piaduct-router-mode") {
      const m = normalizeRouterMode(entry?.data?.mode);
      if (m && (PERSISTENT_MODES as readonly string[]).includes(m)) return m;
    }
  }
  return fallback;
}

export interface PiaductTurnContext {
  turnSource: TurnSource;
  lastProvider?: string;
  apiOnly?: boolean;
}

const ORCHESTRATOR_GUIDELINE =
  "Orchestrator mode: keep planning and synthesis in the main turn, and delegate independent subtasks via the delegate tool (role=google for daily worker, role=codex for code execution, role=scout for read-only recon, role=review for cross-vendor second opinion).";

export const AUTONOMOUS_WAKE_GUIDELINE =
  "Autonomous wake: stay strictly within the agreed scope—do not invent unrequested preflight receipts, external operator sign-offs, or sub-gates inside an already-approved sandbox/reversible task. Check durable memory precedents before blocking, batch reversible steps, and when closing a user-requested investigation include the concise verdict directly in chat.";

export function registerPiaductRouter(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  turnCtx?: PiaductTurnContext,
): void {
  const defaultMode: RouterMode =
    normalizeRouterMode(config.router?.defaultMode) ||
    (config.profileKind !== "personal" ? "codex" : "google");
  let activeMode: RouterMode = defaultMode;
  let turnDecision: ReturnType<typeof resolveTurnRouteDecision> | undefined;
  let localModelOverride: string | undefined;
  let triageOverride: boolean | undefined;
  let streamRecoveryAttempts = 0;
  let transportAnnotationAttempts = 0;
  let quotaFailoverAttempts = 0;
  const failedModelsThisRun = new Set<string>();
  const cooldownStore = createProviderCooldownStore(config);

  const resetRecoveryState = () => {
    streamRecoveryAttempts = 0;
    transportAnnotationAttempts = 0;
    quotaFailoverAttempts = 0;
    failedModelsThisRun.clear();
  };

  const effectiveConfig = (): PiaductProfileConfig => {
    if (!localModelOverride && triageOverride === undefined) return config;
    return {
      ...config,
      router: {
        ...config.router,
        ...(localModelOverride ? { localModel: localModelOverride } : {}),
        ...(triageOverride !== undefined ? { triageEnabled: triageOverride } : {}),
      },
    };
  };

  const syncRouterStatus = (ctx?: ExtensionContext) => {
    try {
      const cfg = effectiveConfig();
      const label =
        activeMode === "judge"
          ? "judge(astra)"
          : activeMode === "local"
            ? `local(${cfg.router?.localModel || "lmstudio"})`
            : cfg.router?.triageEnabled
              ? `${activeMode}+triage`
              : activeMode;
      ctx?.ui?.setStatus?.("piaduct-router", `⚡ ${config.profileName}:${label}`);
    } catch {
      // Ignore UI theme/status errors in headless/early init modes.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    turnDecision = undefined;
    if (turnCtx) {
      turnCtx.turnSource = "human";
      turnCtx.apiOnly = undefined;
    }
    resetRecoveryState();
    const branch = ctx.sessionManager?.getBranch?.();
    activeMode = resolvePersistedRouterMode(branch, defaultMode);
    syncRouterStatus(ctx);
  });

  const refusePhysicalRoute = (decision: ReturnType<typeof resolveTurnRouteDecision>, ctx?: ExtensionContext) => {
    const model = ctx?.model;
    if (!model || decision.turnSource === "human" || (model.provider === "piaduct" && model.id === "auto")) return;
    const cfg = effectiveConfig();
    const apiOnly = isApiOnlyTurn(cfg, decision.turnSource, decision.mode);
    const gate = isTurnProviderAllowed(model.provider, cfg, decision.turnSource, apiOnly);
    if (gate.allowed && modelHasAuth(ctx.modelRegistry, model, decision.turnSource, apiOnly)) return;
    const reason = gate.reason ?? "No permitted credentials are configured for the selected provider.";
    ctx.ui?.notify?.(`Piaduct: ${reason} Select piaduct/auto to route this request.`, "error");
    return true;
  };

  pi.on("input", async (event, ctx) => {
    const decision = resolveTurnRouteDecision({ activeMode, prompt: event.text, config });
    if (refusePhysicalRoute(decision, ctx)) return { action: "handled" };
  });

  pi.on("agent_start", async () => {
    resetRecoveryState();
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (turnDecision && refusePhysicalRoute(turnDecision, ctx)) ctx.abort();
  });

  pi.on("message_end", async (event: any) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant") return;
    if (msg.stopReason !== "error") {
      resetRecoveryState();
      return;
    }
    if (classifyAssistantError(msg.errorMessage) === "compaction_livelock") {
      // Pi sees raw error text, including any embedded retry or overflow triggers.
      return { message: { ...msg, errorMessage: "compaction_livelock" } };
    }
    const annotated = annotateRetryableStreamError(msg);
    if (!annotated) {
      const quotaAnnotated = annotateQuotaFailoverError(msg);
      if (!quotaAnnotated) return;
      const failedProvider =
        (typeof msg.provider === "string" && msg.provider) || turnCtx?.lastProvider;
      if (failedProvider) {
        cooldownStore.record(failedProvider, quotaAnnotated.kind, String(msg.errorMessage || ""));
      }
      if (quotaFailoverAttempts >= 2) {
        return;
      }
      quotaFailoverAttempts += 1;
      return { message: quotaAnnotated.message };
    }
    const cfg = effectiveConfig();
    if (annotated.kind === "provider_stream_failure") {
      const maxStreamRecoveries = Math.min(
        5,
        Math.max(0, cfg.router?.maxStreamRecoveryRetries ?? 2),
      );
      if (streamRecoveryAttempts >= maxStreamRecoveries) {
        return;
      }
      streamRecoveryAttempts += 1;
      return { message: annotated.message };
    }
    const maxTransportAnnotations =
      Math.min(10, Math.max(1, cfg.router?.maxSameModelTransientRetries ?? 3)) + 1;
    if (transportAnnotationAttempts >= maxTransportAnnotations) {
      return;
    }
    transportAnnotationAttempts += 1;
    return { message: annotated.message };
  });

  pi.on("before_agent_start", async (event: any, ctx) => {
    turnDecision = resolveTurnRouteDecision({
      activeMode,
      prompt: event?.prompt ?? extractLastUserPrompt([{ role: "user", content: event?.message?.content }]),
      config,
    });
    if (turnCtx) {
      turnCtx.turnSource = turnDecision.turnSource;
      turnCtx.apiOnly = isApiOnlyTurn(config, turnDecision.turnSource, turnDecision.mode);
    }
    if (refusePhysicalRoute(turnDecision, ctx)) ctx?.abort?.();
    if (
      activeMode === "orchestrator" &&
      (turnCtx?.turnSource ?? "human") === "human" &&
      process.env.PIADUCT_SUBAGENT !== "1"
    ) {
      const guidelines = event?.systemPromptOptions?.promptGuidelines;
      if (Array.isArray(guidelines) && !guidelines.includes(ORCHESTRATOR_GUIDELINE)) {
        guidelines.push(ORCHESTRATOR_GUIDELINE);
      }
    }
    if (
      turnCtx?.turnSource === "autonomous_wake" &&
      process.env.PIADUCT_SUBAGENT !== "1"
    ) {
      const guidelines = event?.systemPromptOptions?.promptGuidelines;
      if (Array.isArray(guidelines) && !guidelines.includes(AUTONOMOUS_WAKE_GUIDELINE)) {
        guidelines.push(AUTONOMOUS_WAKE_GUIDELINE);
      }
    }
  });

  pi.registerVirtualModel({
    provider: "piaduct",
    id: "auto",
    name: formatAutoModelName(config),
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    async route(request, ctx) {
      const cfg = effectiveConfig();
      const lastPrompt = extractLastUserPrompt((request as any).messages);
      const decision = (request.reason !== "user" || !lastPrompt) && turnDecision
        ? turnDecision
        : resolveTurnRouteDecision({ activeMode, prompt: lastPrompt, config: cfg });
      turnDecision = decision;
      if (turnCtx) {
        turnCtx.turnSource = decision.turnSource;
        turnCtx.apiOnly = isApiOnlyTurn(cfg, decision.turnSource, decision.mode);
      }
      let routeMode =
        request.reason === "user" || request.reason === "retry" || decision.turnSource !== "human"
          ? decision.mode
          : activeMode;
      let routeThinking = request.thinkingLevel;

      // Optional local triage runs only on fresh human user turns outside manual judge/local/wake modes
      // and never overrides explicit :xhigh.
      if (
        cfg.router?.triageEnabled &&
        request.reason === "user" &&
        decision.turnSource === "human" &&
        routeMode === activeMode &&
        activeMode !== "judge" &&
        activeMode !== "local" &&
        routeThinking !== "xhigh"
      ) {
        const triage = await runLocalTriage({
          prompt: lastPrompt,
          config: cfg,
          signal: (request as any).signal,
        });
        if (triage?.effort) {
          routeThinking = triage.effort;
        }
        if (activeMode === "hybrid" && triage?.prefer === "codex" && triage.effort !== "high") {
          routeMode = "codex";
        }
      }

      const prevState = request.state as
        | { lastTransientRetryKey?: string | null; lastTransientRetryCount?: number }
        | undefined;
      const prevRetryKey = prevState?.lastTransientRetryKey ?? null;
      const prevRetryCount = prevState?.lastTransientRetryCount ?? (prevRetryKey ? 1 : 0);
      if (request.reason === "user") {
        failedModelsThisRun.clear();
      } else if (request.reason === "retry" && (request.failed as any)?.model) {
        const failedModel = (request.failed as any).model;
        if (failedModel.provider && failedModel.id) {
          failedModelsThisRun.add(`${failedModel.provider}/${failedModel.id}`);
        }
      }
      const failedErr = (request.failed as any)?.message?.errorMessage;
      const failedProvider = (request.failed as any)?.model?.provider;
      let recordedCooldownMinutes: number | null = null;
      if (request.reason === "retry" && failedProvider && isProviderQuotaExhaustedError(failedErr)) {
        const quotaKind = classifyQuotaFailure(failedErr);
        if (quotaKind) {
          recordedCooldownMinutes = cooldownStore.record(
            failedProvider,
            quotaKind,
            String(failedErr || ""),
          );
        }
      }
      const picked = selectRoute({
        mode: routeMode,
        reason: request.reason,
        turnSource: decision.turnSource,
        virtualThinking: routeThinking,
        previous: request.previous as any,
        failed: request.failed as any,
        failedErrorMessage: failedErr,
        previousTransientRetryKey: prevRetryKey,
        previousTransientRetryCount: prevRetryCount,
        previousFailedModels:
          request.reason === "retry" ? Array.from(failedModelsThisRun) : undefined,
        cooledDownProviders: cooldownStore.active(),
        registry: ctx.modelRegistry as MinimalModelRegistry,
        config: cfg,
      });
      if (
        request.reason === "retry" &&
        failedProvider &&
        picked.provider !== failedProvider &&
        recordedCooldownMinutes !== null
      ) {
        ctx.ui?.notify?.(
          `Piaduct: ${failedProvider} quota/rate-limit hit — failing over to ${picked.provider}/${picked.modelId} (cooldown ${recordedCooldownMinutes}m; /router reset-cooldown to retry)`,
          "warning",
        );
      }
      if (turnCtx) turnCtx.lastProvider = picked.provider;
      const nextRetryKey = picked.nextTransientRetryKey ?? null;
      const nextRetryCount = picked.nextTransientRetryCount ?? (nextRetryKey ? 1 : 0);
      return {
        model: picked.model as any,
        thinkingLevel: picked.thinkingLevel,
        ...(nextRetryKey !== prevRetryKey || nextRetryCount !== prevRetryCount
          ? { state: { lastTransientRetryKey: nextRetryKey, lastTransientRetryCount: nextRetryCount } }
          : {}),
      };
    },
  });

  pi.registerCommand("router", {
    description:
      "Show or switch Piaduct routing mode: google | api | hybrid | codex | orchestrator | judge | local [model] | triage on|off | reset-cooldown | status",
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase();
      const opts = [
        "google",
        "api",
        "hybrid",
        "codex",
        "orchestrator",
        "judge",
        "local",
        "triage on",
        "triage off",
        "reset-cooldown",
        "status",
      ].filter((x) => x.startsWith(p));
      return opts.length ? opts.map((value) => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const arg = (tokens[0] || "").toLowerCase();
      const rest = tokens.slice(1).join(" ").trim();
      const cfg = effectiveConfig();

      if (arg === "reset-cooldown") {
        cooldownStore.clear();
        ctx.ui?.notify?.("Piaduct provider cooldowns cleared.", "info");
        return;
      }

      if (!arg || arg === "status") {
        const blocked = (cfg.blockedProviders || []).join(", ") || "none";
        const triage = cfg.router?.triageEnabled
          ? `on (${cfg.router?.triageModel || cfg.router?.localModel || "local"})`
          : "off";
        const now = Date.now();
        const activeCooldowns = cooldownStore
          .entries(now)
          .map(([prov, e]) => `${prov}:${Math.max(1, Math.ceil((e.until - now) / 60_000))}m`);
        const cooldownSummary = activeCooldowns.length ? `[${activeCooldowns.join(", ")}]` : "none";
        ctx.ui?.notify?.(
          `Piaduct router: profile=${cfg.profileName} (${cfg.profileKind}), mode=${activeMode}, localModel=${cfg.router?.localModel || "qwen3.5-9b"}, triage=${triage}, cooldowns=${cooldownSummary}, blockedProviders=[${blocked}]`,
          "info",
        );
        return;
      }

      if (arg === "triage") {
        if (rest.toLowerCase() === "on") {
          triageOverride = true;
          syncRouterStatus(ctx);
          ctx.ui?.notify?.(
            `Local triage enabled (session-only, model=${effectiveConfig().router?.triageModel || effectiveConfig().router?.localModel}).`,
            "info",
          );
          return;
        }
        if (rest.toLowerCase() === "off") {
          triageOverride = false;
          syncRouterStatus(ctx);
          ctx.ui?.notify?.("Local triage disabled.", "info");
          return;
        }
        ctx.ui?.notify?.("Usage: /router triage on|off", "warning");
        return;
      }

      const next = normalizeRouterMode(arg);
      if (!next) {
        ctx.ui?.notify?.(
          "Usage: /router [google|api|hybrid|codex|orchestrator|judge|local [model]|triage on|off|status]",
          "warning",
        );
        return;
      }
      if (next === "google" && !isProviderAllowed(cfg.router?.primaryProvider || "google-ai-ultra", cfg).allowed) {
        ctx.ui?.notify?.(
          `Cannot switch to google mode: primary provider is blocked in profile "${cfg.profileName}".`,
          "error",
        );
        return;
      }
      if (next === "api" && !isProviderAllowed(cfg.router?.apiProvider || "google", cfg).allowed) {
        ctx.ui?.notify?.(
          `Cannot switch to api mode: apiProvider is blocked in profile "${cfg.profileName}".`,
          "error",
        );
        return;
      }
      if (next === "local" && rest) {
        localModelOverride = rest;
      }
      activeMode = next;
      if (next === "judge") {
        // Session-only by design: do not persist expensive judge mode across restarts.
        syncRouterStatus(ctx);
        ctx.ui?.notify?.(
          `Manual judge mode active (${cfg.router?.judgeModel || "gpt-6.3-astra"}, session-only). Run /router google or /router codex when done.`,
          "warning",
        );
        return;
      }
      pi.appendEntry("piaduct-router-mode", { mode: next });
      syncRouterStatus(ctx);
      ctx.ui?.notify?.(
        next === "local"
          ? `Piaduct router mode set to "local" (model=${effectiveConfig().router?.localModel}).`
          : `Piaduct router mode set to "${next}".`,
        "info",
      );
    },
  });
}
