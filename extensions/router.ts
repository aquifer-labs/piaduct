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

const VALID_MODES: readonly RouterMode[] = ["google", "hybrid", "codex", "judge", "local"];
const PERSISTENT_MODES: readonly RouterMode[] = ["google", "hybrid", "codex", "local"];

export function normalizeRouterMode(raw: string | undefined): RouterMode | undefined {
  const v = (raw || "").trim().toLowerCase();
  return (VALID_MODES as readonly string[]).includes(v) ? (v as RouterMode) : undefined;
}

/** Human-readable label for `piaduct/auto` showing whether it targets Paid API or subscriptions. */
export function formatAutoModelName(config: PiaductProfileConfig): string {
  const primary = config.router?.primaryProvider;
  const worker = config.router?.workerProvider;
  if (primary === "google" && worker === "google") {
    return `[Auto] Piaduct (API · ${config.profileName})`;
  }
  if (primary === "google-ai-ultra" && worker === "openai-codex") {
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

  const judgeProvider = r.judgeProvider || workerProvider;
  const judgeAstra = r.judgeModel || "gpt-6.3-astra";

  const localProvider = r.localProvider || "lmstudio";
  const localModel = r.localModel || "qwen3.5-9b";

  const level = (virtualThinking || "high").toLowerCase();

  if (mode === "local") {
    return [{ provider: localProvider, modelId: localModel, thinkingLevel: "off" }];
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
  virtualThinking?: string;
  previous?: { model: { provider?: string; id?: string }; thinkingLevel?: string };
  failed?: { model: { provider?: string; id?: string }; thinkingLevel?: string };
  registry: MinimalModelRegistry;
  config: PiaductProfileConfig;
}): RouteCandidateResult {
  const { mode, reason, virtualThinking, previous, failed, registry, config } = params;
  const judgeModel = config.router?.judgeModel || "gpt-6.3-astra";

  // 1. Preserve prompt cache during tool-loop continuations if previous physical model is still permitted.
  if (reason !== "user" && reason !== "retry" && previous?.model?.provider) {
    const prevAllowed = isProviderAllowed(previous.model.provider, config);
    if (prevAllowed.allowed && modelHasAuth(registry, previous.model)) {
      return {
        provider: previous.model.provider,
        modelId: previous.model.id || "",
        thinkingLevel: (previous.thinkingLevel as CandidateSpec["thinkingLevel"]) || "medium",
        model: previous.model,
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
      if (!isProviderAllowed(c.provider, config).allowed) {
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

  // On retry, skip the failed model first; if nothing else exists, allow any compliant available model.
  const picked = tryList(reason === "retry") ?? tryList(false);
  if (picked) {
    return picked;
  }

  // Last resort: pick any authenticated & policy-allowed model EXCEPT the manual-only judge model.
  if (typeof registry.getAvailable === "function") {
    for (const m of registry.getAvailable()) {
      if (mode !== "judge" && m.id === judgeModel) {
        continue;
      }
      if (isProviderAllowed(m.provider, config).allowed) {
        return {
          provider: m.provider,
          modelId: m.id,
          thinkingLevel: "medium",
          model: m,
        };
      }
    }
  }

  throw new Error(
    `Piaduct router (${config.profileName}/${mode}): no authenticated policy-compliant model found. Run /login google-ai-ultra or /login openai-codex, or start a local OpenAI-compatible server.`,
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

export function registerPiaductRouter(pi: ExtensionAPI, config: PiaductProfileConfig): void {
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
    const branch = ctx.sessionManager?.getBranch?.();
    activeMode = resolvePersistedRouterMode(branch, defaultMode);
    syncRouterStatus(ctx);
  });

  pi.registerVirtualModel({
    provider: "piaduct",
    id: "auto",
    name: formatAutoModelName(config),
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    async route(request, ctx) {
      const cfg = effectiveConfig();
      let routeMode = activeMode;
      let routeThinking = request.thinkingLevel;

      // Optional local triage runs only on fresh user turns outside manual judge/local modes
      // and never overrides explicit :xhigh.
      if (
        cfg.router?.triageEnabled &&
        request.reason === "user" &&
        activeMode !== "judge" &&
        activeMode !== "local" &&
        routeThinking !== "xhigh"
      ) {
        const prompt = extractLastUserPrompt((request as any).messages);
        const decision = await runLocalTriage({
          prompt,
          config: cfg,
          signal: (request as any).signal,
        });
        if (decision?.effort) {
          routeThinking = decision.effort;
        }
        if (activeMode === "hybrid" && decision?.prefer === "codex" && decision.effort !== "high") {
          routeMode = "codex";
        }
      }

      const picked = selectRoute({
        mode: routeMode,
        reason: request.reason,
        virtualThinking: routeThinking,
        previous: request.previous as any,
        failed: request.failed as any,
        registry: ctx.modelRegistry as MinimalModelRegistry,
        config: cfg,
      });
      return {
        model: picked.model as any,
        thinkingLevel: picked.thinkingLevel,
      };
    },
  });

  pi.registerCommand("router", {
    description:
      "Show or switch Piaduct routing mode: google | hybrid | codex | judge | local [model] | triage on|off | status",
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase();
      const opts = ["google", "hybrid", "codex", "judge", "local", "triage on", "triage off", "status"].filter((x) =>
        x.startsWith(p),
      );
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
          "Usage: /router [google|hybrid|codex|judge|local [model]|triage on|off|status]",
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
