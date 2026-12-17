// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfileConfig, type PiaductProfileConfig } from "./profile-config.ts";
import { evaluateNativeGuard, loadGuardRuleset } from "./shell-guard.ts";

export type GuardHarness = "claude" | "codex";

export interface HookPayload {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  scratchpad_dir?: string;
  session_id?: string;
}

export interface HookStdoutOutput {
  hookSpecificOutput?: {
    hookEventName: string;
    permissionDecision: "deny" | "ask";
    permissionDecisionReason: string;
  };
}

/** Resolve Piaduct profile config from explicit `--profile` / `--config` or standard XDG locations. */
export function resolveGuardProfileConfig(params: {
  profile?: string;
  configPath?: string;
  locale?: string;
  env?: Record<string, string | undefined>;
}): PiaductProfileConfig {
  const baseEnv = { ...(params.env || process.env) };
  if (params.profile) {
    baseEnv.PIADUCT_PROFILE = params.profile;
  }
  const profileName = baseEnv.PIADUCT_PROFILE?.trim() || "personal";
  if (params.configPath) {
    baseEnv.PIADUCT_PROFILE_CONFIG = params.configPath;
  } else if (!baseEnv.PIADUCT_PROFILE_CONFIG) {
    const xdg = baseEnv.XDG_CONFIG_HOME || path.join(baseEnv.HOME || os.homedir(), ".config");
    const candidate = path.join(xdg, "piaduct", "profiles", `${profileName}.json`);
    if (fs.existsSync(candidate)) {
      baseEnv.PIADUCT_PROFILE_CONFIG = candidate;
    }
  }
  const { config } = loadProfileConfig(baseEnv);
  if (params.locale) {
    config.locale = params.locale;
  }
  return config;
}

/** Evaluate Claude/Codex PreToolUse hook JSON synchronously using Piaduct's native shell-guard. */
export function evaluateExternalHookPayload(params: {
  rawStdin: string;
  harness: GuardHarness;
  config: PiaductProfileConfig;
  env?: Record<string, string | undefined>;
}): HookStdoutOutput {
  const failClosed = (reason: string): HookStdoutOutput => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });

  let payload: HookPayload;
  try {
    payload = JSON.parse((params.rawStdin || "").trim() || "{}") as HookPayload;
  } catch (err) {
    return failClosed(
      `Piaduct guard fail-closed: invalid hook JSON (${err instanceof Error ? err.message : String(err)}).`,
    );
  }

  if (!payload || typeof payload !== "object" || typeof payload.tool_name !== "string" || !payload.tool_name.trim()) {
    return failClosed("Piaduct guard fail-closed: missing tool_name in hook payload.");
  }

  if (payload.hook_event_name && payload.hook_event_name !== "PreToolUse") {
    return {};
  }

  const baseEnv = { ...(params.env || process.env) };
  if (typeof payload.scratchpad_dir === "string" && payload.scratchpad_dir.trim() && !baseEnv.PIADUCT_SCRATCHPAD_DIR) {
    baseEnv.PIADUCT_SCRATCHPAD_DIR = payload.scratchpad_dir.trim();
  }
  if (typeof payload.session_id === "string" && payload.session_id.trim() && !baseEnv.ORCA_SESSION_ID) {
    baseEnv.ORCA_SESSION_ID = payload.session_id.trim();
  }

  const { ruleset } = loadGuardRuleset(
    params.config.nativeGuard?.rulesFiles || [],
    baseEnv,
    params.config.nativeGuard,
    params.config.modules,
  );
  const verdict = evaluateNativeGuard({
    toolName: payload.tool_name,
    input: payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {},
    config: params.config,
    ruleset,
    cwd: typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd(),
    env: baseEnv,
  });

  if (!verdict.block) {
    return {};
  }

  // Codex PreToolUse ignores "ask" and runs the tool unless blocked, so map "ask" -> "deny" for codex.
  const decision: "deny" | "ask" =
    params.harness === "codex" || verdict.action === "deny" ? "deny" : "ask";
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: verdict.reason || `Blocked by Piaduct guard (${verdict.ruleKey || "policy"}).`,
    },
  };
}

function parseCliArgs(argv: readonly string[]): {
  harness: GuardHarness;
  profile?: string;
  configPath?: string;
  locale?: string;
  help: boolean;
} {
  let harness: GuardHarness = "claude";
  let profile: string | undefined;
  let configPath: string | undefined;
  let locale: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--harness" && argv[i + 1]) {
      const val = argv[++i].trim().toLowerCase();
      harness = val === "codex" ? "codex" : "claude";
    } else if (arg === "--profile" && argv[i + 1]) {
      profile = argv[++i].trim();
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i].trim();
    } else if (arg === "--locale" && argv[i + 1]) {
      locale = argv[++i].trim();
    }
  }
  return { harness, profile, configPath, locale, help };
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "Usage: piaduct guard [--harness claude|codex] [--profile <name>] [--config <path>] [--locale en|ru]\n",
    );
    return;
  }

  try {
    const rawStdin = fs.readFileSync(0, "utf8");
    const config = resolveGuardProfileConfig({
      profile: args.profile,
      configPath: args.configPath,
      locale: args.locale,
    });
    const out = evaluateExternalHookPayload({
      rawStdin,
      harness: args.harness,
      config,
    });
    if (out.hookSpecificOutput) {
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  } catch (err) {
    const out = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Piaduct guard fail-closed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
