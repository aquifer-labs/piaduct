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

const VALID_MODES: readonly RouterMode[] = ["google", "hybrid", "codex", "judge", "local"];
const PERSISTENT_MODES: readonly RouterMode[] = ["google", "hybrid", "codex", "local"];

export function normalizeRouterMode(raw: string | undefined): RouterMode | undefined {
  const v = (raw || "").trim().toLowerCase();
  return (VALID_MODES as readonly string[]).includes(v) ? (v as RouterMode) : undefined;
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

  const syncRouterStatus = (ctx?: ExtensionContext) => {
    try {
      const label = activeMode === "judge" ? "judge(astra)" : activeMode;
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
    name: `Piaduct Auto (${config.profileName})`,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    route(request, ctx) {
      const picked = selectRoute({
        mode: activeMode,
        reason: request.reason,
        virtualThinking: request.thinkingLevel,
        previous: request.previous as any,
        failed: request.failed as any,
        registry: ctx.modelRegistry as MinimalModelRegistry,
        config,
      });
      return {
        model: picked.model as any,
        thinkingLevel: picked.thinkingLevel,
      };
    },
  });

  pi.registerCommand("router", {
    description: "Show or switch Piaduct routing mode: google | hybrid | codex | judge | local | status",
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase();
      const opts = ["google", "hybrid", "codex", "judge", "local", "status"].filter((x) =>
        x.startsWith(p),
      );
      return opts.length ? opts.map((value) => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const arg = args.trim().toLowerCase();
      if (!arg || arg === "status") {
        const blocked = (config.blockedProviders || []).join(", ") || "none";
        ctx.ui?.notify?.(
          `Piaduct router: profile=${config.profileName} (${config.profileKind}), mode=${activeMode}, blockedProviders=[${blocked}]`,
          "info",
        );
        return;
      }
      const next = normalizeRouterMode(arg);
      if (!next) {
        ctx.ui?.notify?.("Usage: /router [google|hybrid|codex|judge|local|status]", "warning");
        return;
      }
      if (next === "google" && !isProviderAllowed(config.router?.primaryProvider || "google-ai-ultra", config).allowed) {
        ctx.ui?.notify?.(
          `Cannot switch to google mode: primary provider is blocked in profile "${config.profileName}".`,
          "error",
        );
        return;
      }
      activeMode = next;
      if (next === "judge") {
        // Session-only by design: do not persist expensive judge mode across restarts.
        syncRouterStatus(ctx);
        ctx.ui?.notify?.(
          `Manual judge mode active (${config.router?.judgeModel || "gpt-6.3-astra"}, session-only). Run /router google or /router codex when done.`,
          "warning",
        );
        return;
      }
      pi.appendEntry("piaduct-router-mode", { mode: next });
      syncRouterStatus(ctx);
      ctx.ui?.notify?.(`Piaduct router mode set to "${next}".`, "info");
    },
  });
}
