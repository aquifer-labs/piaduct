// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DomainModuleId } from "./modules/types.ts";

export type ProfileKind = "personal" | "corporate" | "isolated" | "nda";
export type RouterMode =
  | "google"
  | "api"
  | "hybrid"
  | "codex"
  | "orchestrator"
  | "judge"
  | "local";

export interface RouterProfileConfig {
  defaultMode?: RouterMode;
  autonomousWakeMode?: RouterMode;
  automationMode?: RouterMode;
  primaryProvider?: string;
  primaryOrchestratorModel?: string;
  primaryHeavyModel?: string;
  primaryDailyModel?: string;
  primaryFastModel?: string;
  apiProvider?: string;
  apiHeavyModel?: string;
  apiDailyModel?: string;
  apiFastModel?: string;
  workerProvider?: string;
  workerModel?: string;
  workerStructuredModel?: string;
  workerStructuredThinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  workerFastModel?: string;
  judgeProvider?: string;
  judgeModel?: string;
  localProvider?: string;
  localModel?: string;
  consumerOAuthProviders?: string[];
  triageEnabled?: boolean;
  triageBaseUrl?: string;
  triageApiKeyEnv?: string;
  triageModel?: string;
  triageTimeoutMs?: number;
  maxSameModelTransientRetries?: number;
  maxStreamRecoveryRetries?: number;
  quotaCooldownMinutes?: number;
  rateLimitCooldownMinutes?: number;
  cooldownStatePath?: string;
}

export type ArtesianAutonomyProfile = "advisory" | "assisted" | "autonomous";

export const DEFAULT_ARTESIAN_CORE_EAGER_TOOLS: readonly string[] = [
  "memory.context",
  "memory.store",
  "memory.revise",
  "memory.find",
];

const VALID_ARTESIAN_AUTONOMY_PROFILES = new Set<ArtesianAutonomyProfile>([
  "advisory",
  "assisted",
  "autonomous",
]);

export interface ArtesianProfileConfig {
  enabled?: boolean;
  binary?: string;
  anchorOnCompact?: boolean;
  dreamOnCompact?: boolean;
  /** Core eager MCP tools exposed up front (Artesian v0.8+/v1.0 defaults to 4). */
  coreEagerTools?: string[];
  /** Enable Artesian telemetry_v2 reporting when supported by the runtime. */
  telemetryV2?: boolean;
  /** Enable Pi-side Artesian lifecycle hooks (overridden to false by ARTESIAN_PI_LIFECYCLE=0). */
  lifecycleHooks?: boolean;
  /** Memory autonomy mode for Artesian integration. */
  autonomyProfile?: ArtesianAutonomyProfile;
  /** Optional path to Artesian's scoped 0600 candidate queue file. */
  candidateQueuePath?: string;
}

export interface ExternalPreToolHookConfig {
  command: string;
  args?: string[];
  matcher?: string;
  timeoutMs?: number;
  blockOnAsk?: boolean;
  askBehavior?: "block" | "confirm" | "select" | "allow";
  hardDenyPatterns?: string[];
  onceOnlyPatterns?: string[];
}

export interface NativeGuardConfig {
  enabled?: boolean;
  rulesFiles?: string[];
  extraScratchpadDirs?: string[];
  askBehavior?: "block" | "confirm" | "select" | "allow";
  hardDenyPatterns?: string[];
  onceOnlyPatterns?: string[];
  unknownSqlDecision?: "ask" | "deny";
  sqlAskMode?: "all" | "destructive";
  readonlyUsers?: string[] | Record<string, string[]>;
}

export interface SkillsProfileConfig {
  sources?: string[];
  allowlist?: string[];
}

export interface LauncherManagedConfig {
  managed?: boolean;
  roleDescription?: string | string[];
  ownsSecondOpinion?: boolean;
  collectCommandSignatures?: boolean;
}

export interface PiaductProfileConfig {
  profileName: string;
  profileKind: ProfileKind;
  envBindings?: string[];
  hosts?: string[];
  modules?: DomainModuleId[];
  locale?: string;
  localeDir?: string;
  skills?: SkillsProfileConfig;
  launcher?: LauncherManagedConfig;
  allowedProviders?: string[];
  blockedProviders?: string[];
  router?: RouterProfileConfig;
  protectedPaths?: string[];
  blockRouteChange?: boolean;
  blockLocalMemoryWrites?: boolean;
  allowLocalMemoryFiles?: string[];
  denyOverlayFiles?: string[];
  nativeGuard?: NativeGuardConfig;
  preToolHooks?: ExternalPreToolHookConfig[];
  toolResultMaxChars?: number;
  maxConcurrentDelegates?: number;
  artesian?: ArtesianProfileConfig;
}

/** Expand leading `~/` and `${VAR}` placeholders against the provided env map. */
export function expandEnvAndHome(
  raw: string,
  env: Record<string, string | undefined> = process.env,
): { value: string; missingVars: string[] } {
  const missingVars: string[] = [];
  let expanded = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, key) => {
    const v = env[key];
    if (v === undefined || v === "") {
      missingVars.push(key);
      return "";
    }
    return v;
  });
  if (expanded.startsWith("~/")) {
    expanded = path.join(env.HOME || os.homedir(), expanded.slice(2));
  } else if (expanded === "~") {
    expanded = env.HOME || os.homedir();
  }
  return { value: expanded, missingVars };
}

export function defaultProfileConfig(
  profileName = "personal",
  profileKind: ProfileKind = "personal",
): PiaductProfileConfig {
  return {
    profileName,
    profileKind,
    allowedProviders: [],
    blockedProviders: profileKind !== "personal" ? ["google-ai-ultra"] : [],
    router: {
      defaultMode: profileKind !== "personal" ? "codex" : "google",
      primaryProvider: profileKind !== "personal" ? "openai-codex" : "google-ai-ultra",
      primaryOrchestratorModel: "gemini-4-neon",
      primaryDailyModel: "gemini-4-helium",
      primaryFastModel: "gemini-3.5-flash-lite",
      apiProvider: "google",
      apiHeavyModel: "gemini-4-neon",
      apiDailyModel: "gemini-4-helium",
      apiFastModel: "gemini-3.5-flash-lite",
      workerProvider: "openai-codex",
      workerModel: "gpt-6.2-sol",
      workerStructuredModel: "gpt-6.1-terra",
      workerFastModel: "gpt-6-luna",
      judgeProvider: "openai-codex",
      judgeModel: "gpt-6.3-astra",
      localProvider: "lmstudio",
      localModel: "qwen3.5-9b",
      consumerOAuthProviders: ["google-ai-ultra", "antigravity"],
      triageEnabled: false,
      triageBaseUrl: "http://127.0.0.1:1234/v1",
      triageApiKeyEnv: "LMSTUDIO_API_KEY",
      triageTimeoutMs: 1200,
      maxSameModelTransientRetries: 3,
      maxStreamRecoveryRetries: 2,
    },
    protectedPaths: [],
    blockRouteChange: false,
    denyOverlayFiles: [],
    preToolHooks: [],
    toolResultMaxChars: 24_000,
    artesian: {
      enabled: true,
      binary: "artesian",
      anchorOnCompact: true,
      dreamOnCompact: false,
      coreEagerTools: [...DEFAULT_ARTESIAN_CORE_EAGER_TOOLS],
      telemetryV2: true,
      lifecycleHooks: true,
      autonomyProfile: "assisted",
    },
  };
}

function parseBoolFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  return undefined;
}

function mergeLauncherConfig(
  parsed: LauncherManagedConfig | undefined,
  env: Record<string, string | undefined>,
): LauncherManagedConfig | undefined {
  const envManaged = parseBoolFlag(env.PIADUCT_LAUNCHER_MANAGED);
  const envOwnsSecond = parseBoolFlag(env.PIADUCT_LAUNCHER_OWNS_SECOND_OPINION);
  const envCollectCmds = parseBoolFlag(env.PIADUCT_COLLECT_COMMAND_SIGNATURES);
  const envRoleDesc = env.PIADUCT_LAUNCHER_ROLE_DESCRIPTION?.trim() || undefined;

  if (!parsed && envManaged === undefined && envOwnsSecond === undefined && envCollectCmds === undefined && !envRoleDesc) {
    return undefined;
  }

  const out: LauncherManagedConfig = {};
  if (typeof parsed?.managed === "boolean") out.managed = parsed.managed;
  if (envManaged !== undefined) out.managed = envManaged;

  if (typeof parsed?.ownsSecondOpinion === "boolean") out.ownsSecondOpinion = parsed.ownsSecondOpinion;
  if (envOwnsSecond !== undefined) out.ownsSecondOpinion = envOwnsSecond;

  if (typeof parsed?.collectCommandSignatures === "boolean") {
    out.collectCommandSignatures = parsed.collectCommandSignatures;
  }
  if (envCollectCmds !== undefined) out.collectCommandSignatures = envCollectCmds;

  if (typeof parsed?.roleDescription === "string" && parsed.roleDescription.trim()) {
    out.roleDescription = parsed.roleDescription.trim();
  } else if (Array.isArray(parsed?.roleDescription)) {
    const lines = parsed.roleDescription.map((l) => String(l).trim()).filter(Boolean);
    if (lines.length > 0) out.roleDescription = lines;
  }
  if (envRoleDesc) out.roleDescription = envRoleDesc;

  return Object.keys(out).length > 0 ? out : undefined;
}

// Keep credentials and integration-specific overrides out of the platform baseline.
const PLATFORM_ENV = new Set((
  "PATH HOME USER LOGNAME SHELL SHLVL _ PWD OLDPWD TERM COLORTERM LANG LANGUAGE LC_ALL LC_CTYPE LC_MESSAGES " +
  "TMPDIR TMP TEMP SYSTEMROOT WINDIR COMSPEC PATHEXT USERPROFILE HOMEDRIVE HOMEPATH __CF_USER_TEXT_ENCODING " +
  "PIADUCT_PROFILE PIADUCT_PROFILE_CONFIG PIADUCT_PROFILES_ROOT PIADUCT_CONFIG_ROOT " +
  "PI_CODING_AGENT_DIR PI_CODING_AGENT_SESSION_DIR PI_BIN NODE_BIN PIADUCT_SUBAGENT " +
  "PIADUCT_AUTOMATION PIADUCT_AUTONOMOUS_WAKE"
).split(" "));

export function validateProfileEnvBindings(
  profile: Pick<PiaductProfileConfig, "profileName" | "profileKind" | "envBindings">,
  env: Record<string, string | undefined>,
): void {
  if (profile.envBindings === undefined && profile.profileKind !== "isolated" && profile.profileKind !== "nda") return;

  const bindings = profile.envBindings === undefined ? [] : profile.envBindings;
  if (!Array.isArray(bindings) || !bindings.every((key) => typeof key === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
    throw new Error("Piaduct envBindings must be an array of environment variable names.");
  }
  if (env.PIADUCT_PROFILE && env.PIADUCT_PROFILE !== profile.profileName) {
    throw new Error("Piaduct environment bindings do not match the selected profile.");
  }
  const normalize = (key: string) => process.platform === "win32" ? key.toUpperCase() : key;
  const allowed = new Set([...PLATFORM_ENV, ...bindings.map(normalize)]);
  const foreign = Object.keys(env).filter((key) => env[key] !== undefined && !allowed.has(normalize(key))).sort();
  if (foreign.length) {
    throw new Error(`Piaduct profile rejects foreign inherited environment variables: ${foreign.join(", ")}`);
  }
}

function mergeArtesianConfig(
  base: ArtesianProfileConfig,
  parsed: ArtesianProfileConfig | undefined,
  env: Record<string, string | undefined>,
): ArtesianProfileConfig {
  if (parsed !== undefined && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
    throw new Error("Piaduct artesian config must be an object.");
  }
  const out: ArtesianProfileConfig = {
    ...base,
    ...(parsed || {}),
    coreEagerTools: [...(base.coreEagerTools || DEFAULT_ARTESIAN_CORE_EAGER_TOOLS)],
  };
  if (parsed) {
    if (parsed.coreEagerTools !== undefined) {
      if (
        !Array.isArray(parsed.coreEagerTools) ||
        !parsed.coreEagerTools.every((tool) => typeof tool === "string" && tool.trim().length > 0)
      ) {
        throw new Error("Piaduct artesian.coreEagerTools must be an array of tool names.");
      }
      out.coreEagerTools = parsed.coreEagerTools.map((tool) => tool.trim());
    }
    if (parsed.telemetryV2 !== undefined) {
      if (typeof parsed.telemetryV2 !== "boolean") {
        throw new Error("Piaduct artesian.telemetryV2 must be a boolean.");
      }
      out.telemetryV2 = parsed.telemetryV2;
    }
    if (parsed.lifecycleHooks !== undefined) {
      if (typeof parsed.lifecycleHooks !== "boolean") {
        throw new Error("Piaduct artesian.lifecycleHooks must be a boolean.");
      }
      out.lifecycleHooks = parsed.lifecycleHooks;
    }
    if (parsed.autonomyProfile !== undefined) {
      if (
        typeof parsed.autonomyProfile !== "string" ||
        !VALID_ARTESIAN_AUTONOMY_PROFILES.has(parsed.autonomyProfile as ArtesianAutonomyProfile)
      ) {
        throw new Error("Piaduct artesian.autonomyProfile must be advisory, assisted, or autonomous.");
      }
      out.autonomyProfile = parsed.autonomyProfile as ArtesianAutonomyProfile;
    }
    if (parsed.candidateQueuePath !== undefined) {
      if (typeof parsed.candidateQueuePath !== "string" || !parsed.candidateQueuePath.trim()) {
        throw new Error("Piaduct artesian.candidateQueuePath must be a non-empty path string.");
      }
      out.candidateQueuePath = expandEnvAndHome(parsed.candidateQueuePath.trim(), env).value;
    }
  }
  const envLifecycle = parseBoolFlag(env.ARTESIAN_PI_LIFECYCLE);
  if (envLifecycle === false) {
    out.lifecycleHooks = false;
  } else if (envLifecycle === true && parsed?.lifecycleHooks === undefined) {
    out.lifecycleHooks = true;
  }
  return out;
}

/** True when Artesian lifecycle hooks may run (respects ARTESIAN_PI_LIFECYCLE=0 host-managed invariant). */
export function isArtesianLifecycleEnabled(
  config: Pick<PiaductProfileConfig, "artesian">,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (config.artesian?.enabled === false) return false;
  if (parseBoolFlag(env.ARTESIAN_PI_LIFECYCLE) === false) return false;
  return config.artesian?.lifecycleHooks !== false;
}

/** Load profile config from `PIADUCT_PROFILE_CONFIG` (if present), merging safe defaults. */
export function loadProfileConfig(
  env: Record<string, string | undefined> = process.env,
): { config: PiaductProfileConfig; warnings: string[] } {
  const profileName = env.PIADUCT_PROFILE?.trim() || "personal";
  const inferredKind: ProfileKind =
    profileName === "personal" || profileName === "home" ? "personal" : "corporate";
  const defaults = defaultProfileConfig(profileName, inferredKind);
  const envLauncher = mergeLauncherConfig(undefined, env);
  const defaultsWithEnv: PiaductProfileConfig = {
    ...defaults,
    ...(envLauncher ? { launcher: envLauncher } : {}),
    artesian: mergeArtesianConfig(defaults.artesian || {}, undefined, env),
  };
  const warnings: string[] = [];

  const configPathRaw = env.PIADUCT_PROFILE_CONFIG?.trim();
  if (!configPathRaw) {
    return { config: defaultsWithEnv, warnings };
  }

  const { value: configPath } = expandEnvAndHome(configPathRaw, env);
  let parsed: Partial<PiaductProfileConfig>;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected a JSON object");
    }
  } catch (err) {
    warnings.push(
      `Failed to parse Piaduct profile config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { config: defaultsWithEnv, warnings };
  }

  const profileKind = parsed.profileKind ?? defaults.profileKind;
  if (!["corporate", "personal", "isolated", "nda"].includes(profileKind)) {
    throw new Error("Piaduct profileKind must be personal, corporate, isolated, or nda.");
  }
  validateProfileEnvBindings({ ...parsed, profileKind, profileName: parsed.profileName ?? profileName }, env);
  for (const key of ["allowedProviders", "blockedProviders"] as const) {
    const list = parsed[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every((value) => typeof value === "string" && value.trim()))) {
      throw new Error(`Piaduct ${key} must be an array of provider names.`);
    }
  }

  const base = defaultProfileConfig(parsed.profileName || profileName, profileKind);
  const merged: PiaductProfileConfig = {
    ...base,
    ...parsed,
    profileName: parsed.profileName || base.profileName,
    profileKind,
    hosts: Array.isArray(parsed.hosts)
      ? parsed.hosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
      : undefined,
    modules: Array.isArray(parsed.modules)
      ? (parsed.modules.map((m) => String(m).trim().toLowerCase()).filter(Boolean) as DomainModuleId[])
      : undefined,
    skills: parsed.skills
      ? {
          sources: Array.isArray(parsed.skills.sources)
            ? parsed.skills.sources.map((s) => expandEnvAndHome(String(s), env).value).filter(Boolean)
            : undefined,
          allowlist: Array.isArray(parsed.skills.allowlist)
            ? parsed.skills.allowlist.map((a) => String(a).trim()).filter(Boolean)
            : undefined,
        }
      : undefined,
    launcher: mergeLauncherConfig(
      parsed.launcher && typeof parsed.launcher === "object" ? parsed.launcher : undefined,
      env,
    ),
    allowedProviders: Array.isArray(parsed.allowedProviders)
      ? parsed.allowedProviders
      : base.allowedProviders,
    blockedProviders: Array.isArray(parsed.blockedProviders)
      ? parsed.blockedProviders
      : base.blockedProviders,
    protectedPaths: Array.isArray(parsed.protectedPaths)
      ? parsed.protectedPaths.map((p) => expandEnvAndHome(p, env).value).filter(Boolean)
      : base.protectedPaths,
    denyOverlayFiles: Array.isArray(parsed.denyOverlayFiles)
      ? parsed.denyOverlayFiles
      : base.denyOverlayFiles,
    nativeGuard: parsed.nativeGuard
      ? {
          ...parsed.nativeGuard,
          rulesFiles: Array.isArray(parsed.nativeGuard.rulesFiles)
            ? parsed.nativeGuard.rulesFiles.map((p) => expandEnvAndHome(String(p), env).value).filter(Boolean)
            : undefined,
          extraScratchpadDirs: Array.isArray(parsed.nativeGuard.extraScratchpadDirs)
            ? parsed.nativeGuard.extraScratchpadDirs
                .map((p) => expandEnvAndHome(String(p), env).value)
                .filter(Boolean)
            : undefined,
          readonlyUsers: Array.isArray(parsed.nativeGuard.readonlyUsers)
            ? parsed.nativeGuard.readonlyUsers.map((u) => String(u).trim()).filter(Boolean)
            : parsed.nativeGuard.readonlyUsers && typeof parsed.nativeGuard.readonlyUsers === "object"
              ? Object.fromEntries(
                  Object.entries(parsed.nativeGuard.readonlyUsers).map(([cmd, users]) => [
                    cmd.trim(),
                    Array.isArray(users) ? users.map((u) => String(u).trim()).filter(Boolean) : [],
                  ]),
                )
              : undefined,
        }
      : base.nativeGuard,
    locale: typeof parsed.locale === "string" ? parsed.locale : base.locale,
    localeDir:
      typeof parsed.localeDir === "string"
        ? expandEnvAndHome(parsed.localeDir, env).value
        : base.localeDir,
    preToolHooks: Array.isArray(parsed.preToolHooks)
      ? parsed.preToolHooks
          .filter((h): h is ExternalPreToolHookConfig => Boolean(h && typeof h.command === "string"))
          .map((h) => ({
            ...h,
            command: expandEnvAndHome(h.command, env).value,
            args: Array.isArray(h.args)
              ? h.args.map((a) => expandEnvAndHome(String(a), env).value)
              : undefined,
          }))
      : base.preToolHooks,
    router: {
      ...base.router,
      ...(parsed.router || {}),
    },
    artesian: mergeArtesianConfig(base.artesian || {}, parsed.artesian, env),
  };
  return { config: merged, warnings };
}

export function isProviderAllowed(
  provider: string,
  config: Pick<PiaductProfileConfig, "allowedProviders" | "blockedProviders">,
): { allowed: boolean; reason?: string } {
  const normalized = provider.trim().toLowerCase();
  const blocked = (config.blockedProviders || []).map((p) => p.trim().toLowerCase());
  if (blocked.includes(normalized)) {
    return {
      allowed: false,
      reason: `Provider "${provider}" is blocked in this Piaduct profile.`,
    };
  }
  const allowedList = (config.allowedProviders || [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (allowedList.length > 0 && !allowedList.includes(normalized)) {
    return {
      allowed: false,
      reason: `Provider "${provider}" is not in allowedProviders (${allowedList.join(", ")}).`,
    };
  }
  return { allowed: true };
}
