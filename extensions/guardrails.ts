// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
  expandEnvAndHome,
  isProviderAllowed,
  type ExternalPreToolHookConfig,
  type PiaductProfileConfig,
} from "../lib/profile-config.ts";
import type { PiaductTurnContext, TurnSource } from "./router.ts";

export interface DenyRule {
  source: string;
  pattern: RegExp;
  reason: string;
}

const DESTRUCTIVE_CMD_RE =
  /(?:^|[;&|\n`]\s*)(?:sudo\s+)?(?:rm\s+-[a-zA-Z]*r|rm\s+--recursive|mv\s+|rsync\s+[^;&|\n]*--delete|diskutil\s+(?:erase|partition|apfs\s+delete)|newfs_|mkfs\.|docker\s+volume\s+rm\b)/i;

const ROUTE_CHANGE_RE = /(?:^|[;&|\n`]\s*)(?:sudo\s+)?(?:\/sbin\/)?route\s+change\b/i;

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Convert simple `Bash(cmd args:*)` / `Bash(cmd)` / literal prefix / regex strings into DenyRules. */
function compileRuleString(raw: string, source: string): DenyRule | undefined {
  const s = raw.trim();
  if (!s) return undefined;

  const bashMatch = /^Bash\((.+)\)$/i.exec(s);
  if (bashMatch) {
    const inner = bashMatch[1].trim().replace(/:\*$/, "").replace(/\*$/, "").trim();
    if (!inner) return undefined;
    return {
      source,
      pattern: new RegExp(`(?:^|[;&|\\s])${escapeRegex(inner)}(?:\\s|$|[;&|])`, "i"),
      reason: `Blocked by deny overlay (${source}): ${s}`,
    };
  }

  if (s.startsWith("/") && s.lastIndexOf("/") > 1) {
    const last = s.lastIndexOf("/");
    const body = s.slice(1, last);
    const flags = s.slice(last + 1) || "i";
    return {
      source,
      pattern: new RegExp(body, flags),
      reason: `Blocked by deny overlay (${source}): ${s}`,
    };
  }

  return {
    source,
    pattern: new RegExp(escapeRegex(s), "i"),
    reason: `Blocked by deny overlay (${source}): ${s}`,
  };
}

/** Load external JSON deny rules defensively across common Claude/Codex/custom schemas. */
export function loadDenyOverlays(
  files: readonly string[] | undefined,
  env: Record<string, string | undefined> = process.env,
): { rules: DenyRule[]; warnings: string[] } {
  const rules: DenyRule[] = [];
  const warnings: string[] = [];

  for (const rawPath of files || []) {
    const { value: resolved, missingVars } = expandEnvAndHome(rawPath, env);
    if (missingVars.length > 0) {
      // Unset optional env var (e.g. external corporate repo not mounted on this host).
      continue;
    }
    if (!resolved || !fs.existsSync(resolved)) {
      warnings.push(`Deny overlay file not found: ${resolved}`);
      continue;
    }
    try {
      const data = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
      const pushPattern = (re: string, reason?: string) => {
        try {
          rules.push({
            source: path.basename(resolved),
            pattern: new RegExp(re, "i"),
            reason: reason || `Blocked by deny overlay (${path.basename(resolved)})`,
          });
        } catch {
          warnings.push(`Invalid regex in ${resolved}: ${re}`);
        }
      };

      const ingestList = (arr: unknown[]) => {
        for (const item of arr) {
          if (typeof item === "string") {
            const compiled = compileRuleString(item, path.basename(resolved));
            if (compiled) rules.push(compiled);
          } else if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            if (typeof obj.regex === "string") {
              pushPattern(obj.regex, typeof obj.reason === "string" ? obj.reason : undefined);
            } else if (typeof obj.pattern === "string") {
              const compiled = compileRuleString(obj.pattern, path.basename(resolved));
              if (compiled) {
                if (typeof obj.reason === "string") compiled.reason = obj.reason;
                rules.push(compiled);
              }
            } else if (typeof obj.command === "string") {
              const compiled = compileRuleString(obj.command, path.basename(resolved));
              if (compiled) rules.push(compiled);
            }
          }
        }
      };

      if (Array.isArray(data)) {
        ingestList(data);
      } else if (data && typeof data === "object") {
        const obj = data as Record<string, unknown>;
        for (const key of ["deny", "denyCommands", "rules", "patterns", "blocked"]) {
          if (Array.isArray(obj[key])) ingestList(obj[key] as unknown[]);
        }
        if (Array.isArray(obj.denyRegexes)) {
          for (const r of obj.denyRegexes) {
            if (typeof r === "string") pushPattern(r);
          }
        }
        if (obj.permissions && typeof obj.permissions === "object") {
          const perms = obj.permissions as Record<string, unknown>;
          if (Array.isArray(perms.deny)) ingestList(perms.deny);
        }
      }
    } catch (err) {
      warnings.push(
        `Failed to parse deny overlay ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { rules, warnings };
}

function normalizePathPrefix(p: string): string {
  return path.resolve(p).replace(/\/+$/, "");
}

function commandTouchesProtectedPath(cmd: string, protectedPaths: readonly string[]): string | null {
  for (const raw of protectedPaths) {
    const norm = normalizePathPrefix(raw);
    if (cmd.includes(norm)) {
      return norm;
    }
  }
  return null;
}

/** Deterministic tool call gate (pure, directly testable). */
export function evaluateToolCall(params: {
  toolName: string;
  input: Record<string, unknown>;
  activeProvider?: string;
  config: PiaductProfileConfig;
  denyRules: readonly DenyRule[];
}): { block: boolean; reason?: string } {
  const { toolName, input, activeProvider, config, denyRules } = params;

  if (activeProvider) {
    const providerCheck = isProviderAllowed(activeProvider, config);
    if (!providerCheck.allowed) {
      return {
        block: true,
        reason: `${providerCheck.reason} Switch model via /model or /router before running tools.`,
      };
    }
  }

  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof input.command === "string" ? input.command : "";
    if (!cmd) return { block: false };

    if (config.blockRouteChange && ROUTE_CHANGE_RE.test(cmd)) {
      return {
        block: true,
        reason:
          "Blocked by Piaduct guardrail: `route change` can rewrite the default route on macOS. Use `route add` for exact prefixes only.",
      };
    }

    const protectedPaths = config.protectedPaths || [];
    if (protectedPaths.length > 0 && DESTRUCTIVE_CMD_RE.test(cmd)) {
      const hit = commandTouchesProtectedPath(cmd, protectedPaths);
      if (hit) {
        return {
          block: true,
          reason: `Blocked by Piaduct guardrail: destructive command targets protected path "${hit}".`,
        };
      }
    }

    for (const rule of denyRules) {
      if (rule.pattern.test(cmd)) {
        return { block: true, reason: rule.reason };
      }
    }
  }

  if (toolName === "write" || toolName === "edit") {
    const target = typeof input.path === "string" ? input.path : "";
    if (target) {
      const resolvedTarget = normalizePathPrefix(target);
      for (const raw of config.protectedPaths || []) {
        const prefix = normalizePathPrefix(raw);
        if (resolvedTarget === prefix || resolvedTarget.startsWith(prefix + path.sep)) {
          return {
            block: true,
            reason: `Blocked by Piaduct guardrail: direct file mutation inside protected path "${prefix}".`,
          };
        }
      }
    }
  }

  return { block: false };
}

export const DEFAULT_EXTERNAL_HOOK_MATCHER = /^(?:Bash|Write|Edit|mcp__.*)$/;

/** Map Pi tool names to Claude-Code-compatible PreToolUse hook tool names. */
export function normalizeHookToolName(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (lower === "bash" || lower === "powershell") return "Bash";
  if (lower === "write") return "Write";
  if (lower === "edit") return "Edit";
  return toolName;
}

export interface ExternalHookVerdict {
  block: boolean;
  action: "allow" | "deny" | "ask";
  reason?: string;
  hookToolName?: string;
}

function matchesHardDenyPattern(reason: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0 || !reason) return false;
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.startsWith("/") && p.lastIndexOf("/") > 1) {
      const last = p.lastIndexOf("/");
      try {
        const re = new RegExp(p.slice(1, last), p.slice(last + 1) || "i");
        if (re.test(reason)) return true;
      } catch {
        // fallback to case-insensitive substring match below
      }
    }
    if (reason.toLowerCase().includes(p.toLowerCase())) return true;
  }
  return false;
}

/** Return true for unattended automation/routine turns where interactive approval dialogs must fail closed. */
export function isNonInteractiveTurn(
  turnSource: TurnSource | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env.PIADUCT_AUTOMATION === "1" ||
    turnSource === "automation" ||
    turnSource === "automation_api" ||
    turnSource === "automation_codex"
  );
}

/** Build concise native confirm title and message for Orca/Pi interactive approval dialogs. */
export function formatApprovalPrompt(params: {
  toolName: string;
  hookToolName?: string;
  input: Record<string, unknown>;
  reason?: string;
}): { title: string; message: string } {
  const displayTool = params.hookToolName || normalizeHookToolName(params.toolName);
  const title = `Approve ${displayTool}?`;
  const input = params.input || {};
  let summary = "";
  if (typeof input.command === "string" && input.command.trim()) {
    summary = input.command.trim();
  } else {
    try {
      summary = JSON.stringify(input, null, 2);
    } catch {
      summary = String(input);
    }
  }
  if (summary.length > 600) {
    summary = `${summary.slice(0, 597)}...`;
  }
  const baseReason = (params.reason || "Action requires explicit user approval.").trim();
  const message = summary ? `${baseReason}\n\n${summary}` : baseReason;
  return { title, message };
}

/** Execute configured external Claude-Code-compatible PreToolUse hooks (fail-open unless deny/ask returned). */
export function runExternalPreToolHooks(params: {
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
  hooks: readonly ExternalPreToolHookConfig[] | undefined;
  env?: Record<string, string | undefined>;
}): ExternalHookVerdict {
  const hooks = params.hooks || [];
  if (hooks.length === 0) return { block: false, action: "allow" };

  const hookToolName = normalizeHookToolName(params.toolName);
  const envMap = params.env || process.env;

  for (const hook of hooks) {
    if (!hook.command) continue;
    let matcher: RegExp;
    try {
      matcher = hook.matcher ? new RegExp(hook.matcher) : DEFAULT_EXTERNAL_HOOK_MATCHER;
    } catch {
      continue;
    }
    if (!matcher.test(hookToolName)) continue;

    const cmdPath = expandEnvAndHome(hook.command, envMap).value;
    if (!cmdPath || (cmdPath.includes("/") && !fs.existsSync(cmdPath))) {
      continue;
    }

    const args = Array.isArray(hook.args)
      ? hook.args.map((a) => expandEnvAndHome(String(a), envMap).value)
      : [];
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: hookToolName,
      tool_input: params.input || {},
      ...(params.cwd ? { cwd: params.cwd } : {}),
    });
    const timeoutMs = Math.min(Math.max(Number(hook.timeoutMs || 5000), 500), 30000);

    const res = spawnSync(cmdPath, args, {
      input: payload,
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, ...(params.env || {}) },
    });
    const outText = (res.stdout || "").trim();
    if (!outText) continue;

    let parsed: any;
    try {
      parsed = JSON.parse(outText);
    } catch {
      continue;
    }
    const hookOut = parsed?.hookSpecificOutput ?? parsed;
    const decision = String(hookOut?.permissionDecision ?? hookOut?.decision ?? "").toLowerCase();
    const reason = String(hookOut?.permissionDecisionReason ?? hookOut?.reason ?? "").trim();

    if (decision === "deny") {
      return {
        block: true,
        action: "deny",
        reason: reason || `Blocked by external PreToolUse hook (${path.basename(cmdPath)}).`,
        hookToolName,
      };
    }

    if (decision === "ask") {
      const effectiveReason = reason || `Blocked by external PreToolUse hook (${path.basename(cmdPath)}).`;
      if (matchesHardDenyPattern(effectiveReason, hook.hardDenyPatterns)) {
        return {
          block: true,
          action: "deny",
          reason: effectiveReason,
          hookToolName,
        };
      }
      const askMode = hook.askBehavior ?? (hook.blockOnAsk === false ? "allow" : "block");
      if (askMode === "allow") {
        continue;
      }
      if (askMode === "confirm") {
        return {
          block: true,
          action: "ask",
          reason: effectiveReason,
          hookToolName,
        };
      }
      return {
        block: true,
        action: "deny",
        reason: effectiveReason,
        hookToolName,
      };
    }
  }

  return { block: false, action: "allow" };
}

export function registerPiaductGuardrails(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  turnCtx?: PiaductTurnContext,
): void {
  const { rules, warnings } = loadDenyOverlays(config.denyOverlayFiles);
  let warnedOnce = false;

  const checkActiveProvider = (ctx: ExtensionContext) => {
    const provider = ctx.model?.provider;
    if (!provider || provider === "piaduct") return;
    const res = isProviderAllowed(provider, config);
    if (!res.allowed) {
      ctx.ui?.notify?.(
        `${res.reason} Switch to a compliant model (/model) or use piaduct/auto.`,
        "error",
      );
      try {
        ctx.ui?.setStatus?.("piaduct-guard", "⛔ BLOCKED PROVIDER");
      } catch {
        // ignore
      }
    } else {
      try {
        ctx.ui?.setStatus?.("piaduct-guard", undefined);
      } catch {
        // ignore
      }
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!warnedOnce && warnings.length > 0) {
      warnedOnce = true;
      for (const w of warnings) {
        ctx.ui?.notify?.(w, "warning");
      }
    }
    checkActiveProvider(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    checkActiveProvider(ctx);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    checkActiveProvider(ctx);
  });

  pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
    const input = (event.input || {}) as Record<string, unknown>;
    const verdict = evaluateToolCall({
      toolName: event.toolName,
      input,
      activeProvider: ctx.model?.provider === "piaduct" ? undefined : ctx.model?.provider,
      config,
      denyRules: rules,
    });
    if (verdict.block) {
      return { block: true, reason: verdict.reason, terminate: true };
    }
    const hookVerdict = runExternalPreToolHooks({
      toolName: event.toolName,
      input,
      cwd: process.cwd(),
      hooks: config.preToolHooks,
    });
    if (hookVerdict.action === "deny") {
      return { block: true, reason: hookVerdict.reason };
    }
    if (hookVerdict.action === "ask") {
      if (
        isNonInteractiveTurn(turnCtx?.turnSource, process.env) ||
        !ctx.hasUI ||
        typeof ctx.ui?.confirm !== "function"
      ) {
        return { block: true, reason: hookVerdict.reason };
      }
      const { title, message } = formatApprovalPrompt({
        toolName: event.toolName,
        hookToolName: hookVerdict.hookToolName,
        input,
        reason: hookVerdict.reason,
      });
      const approved = await ctx.ui.confirm(title, message);
      if (approved !== true) {
        return { block: true, reason: `User declined approval: ${hookVerdict.reason}` };
      }
    }
  });
}
