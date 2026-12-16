// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  resolveHostAdapters,
  unwrapOpenBotEnvelope,
  unwrapOrcaEnvelope,
} from "../lib/hosts/index.ts";
import {
  isProviderAllowed,
  type PiaductProfileConfig,
  type RouterMode,
} from "../lib/profile-config.ts";

export { unwrapOpenBotEnvelope, unwrapOrcaEnvelope };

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

const NON_TRANSIENT_ERROR_RE =
  /\b(?:400|401|403|404|413|422|429|529)\b|rate[\s_-]*limit|quota|exhausted|insufficient|unauthorized|forbidden|invalid(?:[\s_-]+(?:api|model|request|argument))?|context[\s_-]*(?:length|window)|overloaded/i;
const TRANSIENT_TRANSPORT_ERROR_RE =
  /\b1012\b|service restart|websocket\s+closed|econnreset|etimedout|epipe|econnrefused|socket hang up|other side closed|und_err_socket|fetch failed|connect\s+timeout|und_err_connect_timeout|client network socket disconnected|tls\s+connection|bad gateway|service unavailable|gateway timeout|\b50[234]\b/i;
const NON_RETRYABLE_GOOGLE_LIMIT_RE =
  /reached\s+(?:your\s+monthly|today's)\s+.*?(?:allowance|limit)|monthly\s+google\s+ai\s+ultra\s+allowance\s+reached|is\s+not\s+available\s+on\s+the\s+google\s+ai\s+ultra\s+plan|insufficient_quota|out\s+of\s+budget|quota\s+exceeded|\bbilling\b|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|GoUsageLimitError|FreeUsageLimitError/i;
const GOOGLE_INTERACTIONS_STATUS_FAILED_RE =
  /\binteraction ended with status\s+(?:failed|incomplete)\b/i;
const GOOGLE_INTERACTIONS_PREMATURE_EOF_RE =
  /\bgoogle stream ended before interaction\.completed\b/i;
const ALREADY_ANNOTATED_RETRYABLE_RE =
  /provider stopped with:\s*error|stream ended before a terminal response event/i;

/** Returns true only for transient transport drops (e.g. WebSocket 1012), never quota/auth/4xx errors. */
export function isTransientTransportError(errorMessage?: string): boolean {
  const msg = (errorMessage || "").trim();
  if (!msg) return false;
  if (NON_TRANSIENT_ERROR_RE.test(msg)) return false;
  return TRANSIENT_TRANSPORT_ERROR_RE.test(msg);
}

/** True for mid-turn Google Interactions stream failures omitted by pi-ai's default retry pattern. */
export function isGoogleInteractionsStreamFailure(errorMessage?: string): boolean {
  const msg = (errorMessage || "").trim();
  if (!msg) return false;
  if (NON_TRANSIENT_ERROR_RE.test(msg) || NON_RETRYABLE_GOOGLE_LIMIT_RE.test(msg)) {
    return false;
  }
  return (
    GOOGLE_INTERACTIONS_STATUS_FAILED_RE.test(msg) ||
    GOOGLE_INTERACTIONS_PREMATURE_EOF_RE.test(msg)
  );
}

/** Annotate retryable Google Interactions terminal errors so Pi triggers auto-retry and failover. */
export function annotateGoogleInteractionsRetryableError<
  T extends { role?: string; stopReason?: string; errorMessage?: string },
>(message: T | undefined): T | undefined {
  if (!message || message.role !== "assistant" || message.stopReason !== "error") {
    return undefined;
  }
  const msg = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (!isGoogleInteractionsStreamFailure(msg)) return undefined;
  if (ALREADY_ANNOTATED_RETRYABLE_RE.test(msg)) return undefined;
  const suffix = GOOGLE_INTERACTIONS_PREMATURE_EOF_RE.test(msg)
    ? " (stream ended before a terminal response event)"
    : " (provider stopped with: error)";
  return { ...message, errorMessage: `${msg}${suffix}` };
}

export interface MinimalModelRegistry {
  find(provider: string, modelId: string): unknown | undefined;
  hasConfiguredAuth?(model: any): boolean;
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
      return "autonomous_wake";
    }
    const window = extractInlineDirectiveWindow(trimmed);
    if (/^\s*\[(?:Routine|Automation):api\]/im.test(window)) return "automation_api";
    if (/^\s*\[(?:Routine|Automation):codex\]/im.test(window)) return "automation_codex";
  }

  for (const adapter of adapters) {
    const unwrapped = hostResults.get(adapter.id) ?? { text: trimmed };
    const classified = adapter.classifyTurn?.(prompt || "", { ...unwrapped, text: trimmed });
    if (classified === "automation" || classified === "human") return classified;
    if (classified === "autonomous_wake") return "autonomous_wake";
  }

  if (env.PIADUCT_AUTOMATION === "1" || (trimmed && GENERIC_AUTOMATION_PREFIX_RE.test(trimmed))) {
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

  if (turnSource === "automation_api") {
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
  const gHydrogen = r.primaryDailyModel || "gemini-4-hydrogen";
  const gFast = r.primaryFastModel || "gemini-3.5-flash-lite";

  const workerProvider = r.workerProvider || "openai-codex";
  const wSol = r.workerModel || "gpt-6.2-sol";
  const wTerra = r.workerStructuredModel || "gpt-6.1-terra";
  const wLuna = r.workerFastModel || "gpt-6-luna";

  const apiProvider = r.apiProvider || "google";
  const aHeavy = r.apiHeavyModel || gNeon;
  const aDaily = r.apiDailyModel || gHydrogen;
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
        { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    if (level === "medium") {
      return [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
        { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    return [
      { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  // Default: "google" (Neon High orchestrator/hard tasks, Hydrogen High daily driver, Flash-Lite triage, Codex executor failover)
  if (level === "low") {
    return [
      { provider: googleProvider, modelId: gFast, thinkingLevel: "low" },
      { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "low" },
      { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  if (level === "medium") {
    return [
      { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "high" },
      { provider: googleProvider, modelId: gNeon, thinkingLevel: "medium" },
      { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
      { provider: workerProvider, modelId: wTerra, thinkingLevel: "medium" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  return [
    { provider: googleProvider, modelId: gNeon, thinkingLevel: "high" },
    { provider: googleProvider, modelId: gHydrogen, thinkingLevel: "high" },
    { provider: workerProvider, modelId: wSol, thinkingLevel: level === "xhigh" ? "xhigh" : "high" },
    { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
    { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
  ];
}

function modelHasAuth(registry: MinimalModelRegistry, model: any): boolean {
  if (typeof registry.hasConfiguredAuth === "function") {
    return registry.hasConfiguredAuth(model);
  }
  return true;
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
    registry,
    config,
  } = params;
  const judgeModel = config.router?.judgeModel || "gpt-6.3-astra";

  // Fail-closed ToS guard: autonomous wakes and scheduled automations must never select or fall back
  // to consumer OAuth Google tiers even if previous sticky state or retries point there.
  const consumerOAuth = config.router?.consumerOAuthProviders ?? ["google-ai-ultra", "antigravity"];
  const effectivePolicy: Pick<PiaductProfileConfig, "allowedProviders" | "blockedProviders"> =
    turnSource !== "human" && consumerOAuth.length > 0
      ? {
          allowedProviders: config.allowedProviders,
          blockedProviders: Array.from(
            new Set([...(config.blockedProviders || []), ...consumerOAuth]),
          ),
        }
      : config;

  // 1. Preserve prompt cache during tool-loop continuations if previous physical model is still permitted.
  if (reason !== "user" && reason !== "retry" && previous?.model?.provider) {
    const prevAllowed = isProviderAllowed(previous.model.provider, effectivePolicy);
    if (prevAllowed.allowed && modelHasAuth(registry, previous.model)) {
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

  const candidates = buildCandidates(mode, virtualThinking, config);
  const failedKey = failed?.model ? `${failed.model.provider}/${failed.model.id}` : null;
  const failedProvider = failed?.model?.provider || null;
  const failedSet = new Set<string>(previousFailedModels || []);
  if (reason === "retry" && failedKey) {
    failedSet.add(failedKey);
  }

  const tryList = (opts: {
    skipFailed: boolean;
    skipFailedProvider?: boolean;
  }): RouteCandidateResult | undefined => {
    for (const c of candidates) {
      const key = `${c.provider}/${c.modelId}`;
      if (opts.skipFailed && failedSet.has(key)) {
        continue;
      }
      if (opts.skipFailedProvider && failedProvider && c.provider === failedProvider) {
        continue;
      }
      if (!isProviderAllowed(c.provider, effectivePolicy).allowed) {
        continue;
      }
      const found = registry.find(c.provider, c.modelId);
      if (found && modelHasAuth(registry, found)) {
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
  const errMsg = failedErrorMessage ?? failed?.message?.errorMessage;
  const isTransient = reason === "retry" && Boolean(failedKey) && isTransientTransportError(errMsg);
  const prevCount =
    failedKey && previousTransientRetryKey === failedKey ? (previousTransientRetryCount ?? 1) : 0;
  const retrySameModel = isTransient && prevCount < maxSameModelRetries;

  if (retrySameModel) {
    const pickedTransient = tryList({ skipFailed: false });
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

  // On Google Interactions mid-turn failures, prefer another compliant provider before another same-provider model.
  const isInteractionsFailure =
    reason === "retry" && Boolean(failedKey) && isGoogleInteractionsStreamFailure(errMsg);
  const picked =
    (isInteractionsFailure
      ? tryList({ skipFailed: true, skipFailedProvider: true }) ?? tryList({ skipFailed: true })
      : tryList({ skipFailed: reason === "retry" })) ?? tryList({ skipFailed: false });
  if (picked) {
    return {
      ...picked,
      nextTransientRetryKey: null,
      nextTransientRetryCount: 0,
    };
  }

  // Last resort: pick any authenticated & policy-allowed model EXCEPT the manual-only judge model (skipping failed models first).
  if (typeof registry.getAvailable === "function") {
    for (const skipFailedInFallback of [true, false]) {
      for (const m of registry.getAvailable()) {
        if (mode !== "judge" && m.id === judgeModel) {
          continue;
        }
        if (skipFailedInFallback && failedSet.has(`${m.provider}/${m.id}`)) {
          continue;
        }
        if (isProviderAllowed(m.provider, effectivePolicy).allowed) {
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
    `Piaduct router (${config.profileName}/${mode}): no authenticated policy-compliant model found for turnSource=${turnSource}. Run /login google-ai-ultra, /login openai-codex, configure GEMINI_API_KEY, or start a local OpenAI-compatible server.`,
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
}

const ORCHESTRATOR_GUIDELINE =
  "Orchestrator mode: keep planning and synthesis in the main turn, and delegate independent subtasks via the delegate tool (role=google for daily worker, role=codex for code execution, role=scout for read-only recon, role=review for cross-vendor second opinion).";

export function registerPiaductRouter(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  turnCtx?: PiaductTurnContext,
): void {
  const defaultMode: RouterMode =
    normalizeRouterMode(config.router?.defaultMode) ||
    (config.profileKind === "corporate" ? "codex" : "google");
  let activeMode: RouterMode = defaultMode;
  let localModelOverride: string | undefined;
  let triageOverride: boolean | undefined;
  const MAX_GOOGLE_INTERACTIONS_RECOVERIES = 2;
  let googleInteractionsRecoveryAttempts = 0;
  const failedModelsThisRun = new Set<string>();

  const resetRecoveryState = () => {
    googleInteractionsRecoveryAttempts = 0;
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
    if (turnCtx) turnCtx.turnSource = "human";
    resetRecoveryState();
    const branch = ctx.sessionManager?.getBranch?.();
    activeMode = resolvePersistedRouterMode(branch, defaultMode);
    syncRouterStatus(ctx);
  });

  pi.on("agent_start", async () => {
    resetRecoveryState();
  });

  pi.on("message_end", async (event: any) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant") return;
    if (msg.stopReason !== "error") {
      resetRecoveryState();
      return;
    }
    if (googleInteractionsRecoveryAttempts >= MAX_GOOGLE_INTERACTIONS_RECOVERIES) {
      return;
    }
    const annotated = annotateGoogleInteractionsRetryableError(msg);
    if (!annotated) return;
    googleInteractionsRecoveryAttempts += 1;
    return { message: annotated };
  });

  pi.on("before_agent_start", async (event: any) => {
    if (turnCtx && typeof event?.prompt === "string") {
      turnCtx.turnSource = classifyTurnSource(event.prompt);
    }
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
  });

  pi.registerVirtualModel({
    provider: "piaduct",
    id: "auto",
    name: formatAutoModelName(config),
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    async route(request, ctx) {
      const cfg = effectiveConfig();
      const lastPrompt = extractLastUserPrompt((request as any).messages);
      const decision = resolveTurnRouteDecision({ activeMode, prompt: lastPrompt, config: cfg });
      if (turnCtx) turnCtx.turnSource = decision.turnSource;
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
      const picked = selectRoute({
        mode: routeMode,
        reason: request.reason,
        turnSource: decision.turnSource,
        virtualThinking: routeThinking,
        previous: request.previous as any,
        failed: request.failed as any,
        failedErrorMessage: (request.failed as any)?.message?.errorMessage,
        previousTransientRetryKey: prevRetryKey,
        previousTransientRetryCount: prevRetryCount,
        previousFailedModels:
          request.reason === "retry" ? Array.from(failedModelsThisRun) : undefined,
        registry: ctx.modelRegistry as MinimalModelRegistry,
        config: cfg,
      });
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
      "Show or switch Piaduct routing mode: google | api | hybrid | codex | orchestrator | judge | local [model] | triage on|off | status",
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
        "status",
      ].filter((x) => x.startsWith(p));
      return opts.length ? opts.map((value) => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const arg = (tokens[0] || "").toLowerCase();
      const rest = tokens.slice(1).join(" ").trim();
      const cfg = effectiveConfig();

      if (!arg || arg === "status") {
        const blocked = (cfg.blockedProviders || []).join(", ") || "none";
        const triage = cfg.router?.triageEnabled
          ? `on (${cfg.router?.triageModel || cfg.router?.localModel || "local"})`
          : "off";
        ctx.ui?.notify?.(
          `Piaduct router: profile=${cfg.profileName} (${cfg.profileKind}), mode=${activeMode}, localModel=${cfg.router?.localModel || "qwen3.5-9b"}, triage=${triage}, blockedProviders=[${blocked}]`,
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
