// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isProviderAllowed,
  type PiaductProfileConfig,
  type RouterMode,
} from "../lib/profile-config.ts";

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
}

const NON_TRANSIENT_ERROR_RE =
  /\b(?:400|401|403|404|413|422|429|529)\b|rate[\s_-]*limit|quota|exhausted|insufficient|unauthorized|forbidden|invalid(?:[\s_-]+(?:api|model|request|argument))?|context[\s_-]*(?:length|window)|overloaded/i;
const TRANSIENT_TRANSPORT_ERROR_RE =
  /\b1012\b|service restart|websocket\s+closed|econnreset|etimedout|epipe|econnrefused|socket hang up|fetch failed|bad gateway|service unavailable|gateway timeout|\b50[234]\b/i;

/** Returns true only for transient transport drops (e.g. WebSocket 1012), never quota/auth/4xx errors. */
export function isTransientTransportError(errorMessage?: string): boolean {
  const msg = (errorMessage || "").trim();
  if (!msg) return false;
  if (NON_TRANSIENT_ERROR_RE.test(msg)) return false;
  return TRANSIENT_TRANSPORT_ERROR_RE.test(msg);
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

const ORCA_WAIT_WAKE_RE =
  /\[Orca:\s*(?:nothing you were waiting for came within \d+ days|the deadline \S+ came before the event you were waiting for|it is \S+,\s*the time you were asked to act at)\b[^\]]*\]/i;
const ORCA_LEADING_BATCH_WAKE_RE = /^\[Orca:\s*\d+\s+messages?\b[^\]]*\]\s*/i;
const ORCA_FIRST_RUN_BLOCK_RE =
  /^\[Orca:\s*you are in your first run\b[^\]]*\]\s*(?:##\s*First run[^\n]*(?:\n+- [^\n]*)+)?\s*/i;
const ORCA_LEADING_HEADER_RE = /^\[Orca:[^\]]+\]\s*(?:<<<[\s\S]*?>>>\s*)?/i;
const ORCA_FILE_CHANGE_BLOCK_RE =
  /^\[Your [^\]]+ changed outside this chat[^\]]*\](?:\n+(?:Added|Removed|Changed|Updated):\n<<<[\s\S]*?>>>|\n+(?:New|Changed|Removed|Updated):[^\n]*)*\s*/i;
const ORCA_AGENT_MAIL_ENVELOPE_RE =
  /(?:^|\n)─{4,}\s*From:\s*\S+[^\n]*─{4,}\n[\s\S]*\n\[Agent mail\.\s*Status never wakes:/i;

const ORCA_AND_GENERIC_WAKE_PATTERNS: readonly RegExp[] = [
  /^(?:─{3,}|-{3,})\s*From:\s*\S+/i,
  /^\[Orca:\s*\d+\s+messages?\b/i,
  /^You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\./i,
  /^Orca restarted\.\s*Resume the original unfinished user task\b/i,
  /^Tidy-up:\s*tidy your memory\b/i,
  /^Look around:\s*find what is waiting on your owner\b/i,
  /^Orca:\s*you were just created\./i,
];

const OPENBOT_WAKE_PATTERNS: readonly RegExp[] = [
  /^Message from OpenBot teammate\b/i,
  /^Your teammate .+ \(.+\) (?:sent you this (?:request|message)|answered your message|sent another result) through OpenBot\b/i,
  /^Task report from OpenBot:/i,
  /^This message comes from your own chat,\s*which started this task with openbot\.start_task\./i,
  /^This is (?:the result of the request that you sent to an OpenBot channel|a note that you sent to your main chat with openbot\.send_message during your work in an OpenBot channel)/i,
  /^(?:You have (?:one|a new) assignment|Your assignment continues) in (?:a|the same) shared OpenBot channel chat\b/i,
  /^OpenBot note(?:,\s*not (?:(?:a message )?from the (?:user|teammate)|written by this (?:teammate|member))|\s+with openbot\.message_task)\b/i,
  /^OpenBot finish check\b/i,
  /^OpenBot thread title\b/i,
  /^Continue this OpenBot conversation\.\n/i,
];

const OPENBOT_LEADING_TAG_RE = /^<openbot_[a-z_]+>[\s\S]*?<\/openbot_[a-z_]+>\s*/i;
const OPENBOT_BG_WAKE_TAG_RE = /<openbot_(?:background_wake|lost_background_work)>/i;
const OPENBOT_HIDDEN_UTILITY_RE =
  /^(?:OpenBot (?:finish check|thread title)\b|You keep the (?:long-term memory|skills) of the agent in this profile\.)/i;
const OPENBOT_CURRENT_MSG_SEP = "--- current message ---";

const OPENBOT_ROUTINE_START_RE = /^Execute one run of an existing OpenBot routine now\./i;
const OPENBOT_ROUTINE_MANUAL_TEST_RE = /^Run type:\s*manual Test run\b/im;
const OPENBOT_ROUTINE_WAIT_RE = /^An event of an existing OpenBot routine continues a wait\b/i;
const GENERIC_AUTOMATION_PREFIX_RE = /^\[(?:Routine|Automation|Scheduled run|Webhook|Cron)\b/i;

function stripLeadingOpenBotTags(text: string): string {
  let out = text.trimStart();
  while (OPENBOT_LEADING_TAG_RE.test(out)) {
    out = out.replace(OPENBOT_LEADING_TAG_RE, "").trimStart();
  }
  return out;
}

/** Strip OpenBot XML context headers and handoff transcript prefixes before turn classification. */
export function unwrapOpenBotEnvelope(raw: string): {
  text: string;
  hasBackgroundWakeTag: boolean;
} {
  const hasBackgroundWakeTag = OPENBOT_BG_WAKE_TAG_RE.test(raw);
  let text = stripLeadingOpenBotTags(raw);
  const sepIdx = text.lastIndexOf(OPENBOT_CURRENT_MSG_SEP);
  if (sepIdx !== -1) {
    text = stripLeadingOpenBotTags(text.slice(sepIdx + OPENBOT_CURRENT_MSG_SEP.length));
  }
  return { text, hasBackgroundWakeTag };
}

/** Strip Orca leading context/first-run headers and detect wait/timer/batch wake markers. */
export function unwrapOrcaEnvelope(raw: string): {
  text: string;
  hasOrcaWake: boolean;
  strippedHeader: boolean;
} {
  let hasOrcaWake = ORCA_WAIT_WAKE_RE.test(raw) || ORCA_AGENT_MAIL_ENVELOPE_RE.test(raw);
  let strippedHeader = false;
  let out = raw.trimStart();

  while (/^\[(?:Orca:|Your [^\]]+ changed outside this chat)/i.test(out)) {
    if (ORCA_LEADING_BATCH_WAKE_RE.test(out)) {
      hasOrcaWake = true;
      strippedHeader = true;
      out = out.replace(ORCA_LEADING_BATCH_WAKE_RE, "").trimStart();
    } else if (ORCA_FIRST_RUN_BLOCK_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_FIRST_RUN_BLOCK_RE, "").trimStart();
    } else if (ORCA_FILE_CHANGE_BLOCK_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_FILE_CHANGE_BLOCK_RE, "").trimStart();
    } else if (ORCA_LEADING_HEADER_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_LEADING_HEADER_RE, "").trimStart();
    } else {
      break;
    }
  }

  return { text: out, hasOrcaWake, strippedHeader };
}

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
): TurnSource {
  const rawTrimmed = (prompt || "").trimStart();
  const { text: afterOpenBot, hasBackgroundWakeTag } = rawTrimmed
    ? unwrapOpenBotEnvelope(rawTrimmed)
    : { text: "", hasBackgroundWakeTag: false };
  const { text: trimmed, hasOrcaWake, strippedHeader } = afterOpenBot
    ? unwrapOrcaEnvelope(afterOpenBot)
    : { text: "", hasOrcaWake: false, strippedHeader: false };

  if (trimmed) {
    if (OPENBOT_HIDDEN_UTILITY_RE.test(trimmed)) return "autonomous_wake";
    const window = extractInlineDirectiveWindow(trimmed);
    if (/^\s*\[(?:Routine|Automation):api\]/im.test(window)) return "automation_api";
    if (/^\s*\[(?:Routine|Automation):codex\]/im.test(window)) return "automation_codex";
  }

  if (OPENBOT_ROUTINE_START_RE.test(trimmed)) {
    return OPENBOT_ROUTINE_MANUAL_TEST_RE.test(trimmed.slice(0, 800)) ? "human" : "automation";
  }
  if (OPENBOT_ROUTINE_WAIT_RE.test(trimmed)) {
    return "automation";
  }
  if (env.PIADUCT_AUTOMATION === "1" || (trimmed && GENERIC_AUTOMATION_PREFIX_RE.test(trimmed))) {
    return "automation";
  }
  if (
    env.PIADUCT_AUTONOMOUS_WAKE === "1" ||
    hasBackgroundWakeTag ||
    hasOrcaWake ||
    (strippedHeader && !trimmed) ||
    (trimmed &&
      (ORCA_AND_GENERIC_WAKE_PATTERNS.some((re) => re.test(trimmed)) ||
        OPENBOT_WAKE_PATTERNS.some((re) => re.test(trimmed))))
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
  const turnSource = classifyTurnSource(params.prompt, params.env);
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
      return [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "xhigh" },
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    if (level === "high") {
      return [
        { provider: workerProvider, modelId: wSol, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    if (level === "medium") {
      return [
        { provider: workerProvider, modelId: wTerra, thinkingLevel: "high" },
        { provider: workerProvider, modelId: wSol, thinkingLevel: "medium" },
        { provider: workerProvider, modelId: wLuna, thinkingLevel: "medium" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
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
      };
    }
  }

  const candidates = buildCandidates(mode, virtualThinking, config);
  const failedKey = failed?.model ? `${failed.model.provider}/${failed.model.id}` : null;

  const tryList = (skipFailed: boolean): RouteCandidateResult | undefined => {
    for (const c of candidates) {
      if (skipFailed && failedKey && `${c.provider}/${c.modelId}` === failedKey) {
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

  // On the first transient transport drop (e.g. WebSocket 1012 Service Restart), retry the same
  // compliant model once before falling back to secondary candidates such as gpt-6.1-terra.
  const errMsg = failedErrorMessage ?? failed?.message?.errorMessage;
  const isTransient = reason === "retry" && Boolean(failedKey) && isTransientTransportError(errMsg);
  const retrySameOnce = isTransient && previousTransientRetryKey !== failedKey;

  if (retrySameOnce) {
    const pickedTransient = tryList(false);
    if (pickedTransient) {
      const pickedKey = `${pickedTransient.provider}/${pickedTransient.modelId}`;
      return {
        ...pickedTransient,
        nextTransientRetryKey: pickedKey === failedKey ? failedKey : null,
      };
    }
  }

  // On subsequent/non-transient retry, skip the failed model first; if nothing else exists, allow any compliant available model.
  const picked = tryList(reason === "retry") ?? tryList(false);
  if (picked) {
    return {
      ...picked,
      nextTransientRetryKey: null,
    };
  }

  // Last resort: pick any authenticated & policy-allowed model EXCEPT the manual-only judge model.
  if (typeof registry.getAvailable === "function") {
    for (const m of registry.getAvailable()) {
      if (mode !== "judge" && m.id === judgeModel) {
        continue;
      }
      if (isProviderAllowed(m.provider, effectivePolicy).allowed) {
        return {
          provider: m.provider,
          modelId: m.id,
          thinkingLevel: "medium",
          model: m,
          nextTransientRetryKey: null,
        };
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
    const branch = ctx.sessionManager?.getBranch?.();
    activeMode = resolvePersistedRouterMode(branch, defaultMode);
    syncRouterStatus(ctx);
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

      const prevState = request.state as { lastTransientRetryKey?: string | null } | undefined;
      const prevRetryKey = prevState?.lastTransientRetryKey ?? null;
      const picked = selectRoute({
        mode: routeMode,
        reason: request.reason,
        turnSource: decision.turnSource,
        virtualThinking: routeThinking,
        previous: request.previous as any,
        failed: request.failed as any,
        failedErrorMessage: (request.failed as any)?.message?.errorMessage,
        previousTransientRetryKey: prevRetryKey,
        registry: ctx.modelRegistry as MinimalModelRegistry,
        config: cfg,
      });
      if (turnCtx) turnCtx.lastProvider = picked.provider;
      const nextRetryKey = picked.nextTransientRetryKey ?? null;
      return {
        model: picked.model as any,
        thinkingLevel: picked.thinkingLevel,
        ...(nextRetryKey !== prevRetryKey ? { state: { lastTransientRetryKey: nextRetryKey } } : {}),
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
