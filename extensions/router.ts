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

const VALID_MODES: readonly RouterMode[] = ["google", "hybrid", "codex", "local"];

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
  const gHeavy = r.primaryHeavyModel || "gemini-4-neon";
  const gMedium = r.primaryMediumModel || "gemini-4-carbon";
  const gFast = r.primaryFastModel || "gemini-3.5-flash-lite";
  const workerProvider = r.workerProvider || "openai-codex";
  const workerPrimary = r.workerModel || "gpt-6.3-astra";
  const workerFallback = "gpt-6.2-sol";
  const localProvider = r.localProvider || "lmstudio";
  const localModel = r.localModel || "qwen3.5-9b";

  const level = (virtualThinking || "high").toLowerCase();

  if (mode === "local") {
    return [{ provider: localProvider, modelId: localModel, thinkingLevel: "off" }];
  }

  if (mode === "codex") {
    const codexThinking: CandidateSpec["thinkingLevel"] =
      level === "low" ? "low" : level === "medium" ? "medium" : "high";
    return [
      { provider: workerProvider, modelId: workerPrimary, thinkingLevel: codexThinking },
      { provider: workerProvider, modelId: workerFallback, thinkingLevel: codexThinking },
      { provider: "openai", modelId: workerPrimary, thinkingLevel: codexThinking },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  if (mode === "hybrid") {
    if (level === "low") {
      return [
        { provider: googleProvider, modelId: gFast, thinkingLevel: "low" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
        { provider: workerProvider, modelId: workerPrimary, thinkingLevel: "low" },
      ];
    }
    if (level === "medium") {
      return [
        { provider: workerProvider, modelId: workerPrimary, thinkingLevel: "medium" },
        { provider: workerProvider, modelId: workerFallback, thinkingLevel: "medium" },
        { provider: googleProvider, modelId: gHeavy, thinkingLevel: "medium" },
        { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
      ];
    }
    return [
      { provider: googleProvider, modelId: gHeavy, thinkingLevel: "high" },
      { provider: workerProvider, modelId: workerPrimary, thinkingLevel: "high" },
      { provider: googleProvider, modelId: gMedium, thinkingLevel: "high" },
      { provider: localProvider, modelId: localModel, thinkingLevel: "off" },
    ];
  }

  // Default: "google" (Google-first, Codex executor/fallback, local safety net)
  const googlePrimaryId = level === "low" ? gFast : level === "medium" ? gMedium : gHeavy;
  const googleThinking: CandidateSpec["thinkingLevel"] =
    level === "low" ? "low" : level === "medium" ? "medium" : "high";

  return [
    { provider: googleProvider, modelId: googlePrimaryId, thinkingLevel: googleThinking },
    { provider: googleProvider, modelId: gHeavy, thinkingLevel: googleThinking },
    { provider: googleProvider, modelId: gMedium, thinkingLevel: "medium" },
    { provider: workerProvider, modelId: workerPrimary, thinkingLevel: googleThinking },
    { provider: workerProvider, modelId: workerFallback, thinkingLevel: "medium" },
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

  // Last resort: pick any authenticated & policy-allowed model in the registry.
  if (typeof registry.getAvailable === "function") {
    for (const m of registry.getAvailable()) {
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
      if (m) return m;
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
      ctx?.ui?.setStatus?.("piaduct-router", `⚡ ${config.profileName}:${activeMode}`);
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
    thinkingLevels: ["low", "medium", "high"],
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
    description: "Show or switch Piaduct routing mode: google | hybrid | codex | local | status",
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase();
      const opts = ["google", "hybrid", "codex", "local", "status"].filter((x) => x.startsWith(p));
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
        ctx.ui?.notify?.("Usage: /router [google|hybrid|codex|local|status]", "warning");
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
      pi.appendEntry("piaduct-router-mode", { mode: next });
      syncRouterStatus(ctx);
      ctx.ui?.notify?.(`Piaduct router mode set to "${next}".`, "info");
    },
  });
}
