// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isProviderAllowed, type PiaductProfileConfig } from "../lib/profile-config.ts";
import type { PiaductTurnContext, TurnSource } from "./router.ts";
import type { ModelUsageInput } from "./usage-tracker.ts";

export type WorkerRole = "codex" | "google" | "structured" | "fast" | "scout" | "review" | "local";
export type WorkerThinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ResolvedWorkerTarget {
  role: WorkerRole;
  provider: string;
  modelId: string;
  thinkingLevel: WorkerThinking;
  readOnly: boolean;
}

export interface SubagentParsedResult {
  text: string;
  turns: number;
  error?: string;
  usage?: { input: number; output: number; cacheRead: number; cost: number };
}

const MAX_RESULT_CHARS = 30_000;

/** Resolve a Piaduct worker role to a policy-compliant provider/model/thinking tuple. */
export function resolveWorkerTarget(
  role: WorkerRole,
  config: PiaductProfileConfig,
  thinkingOverride?: WorkerThinking,
  turnSource: TurnSource = "human",
  parentProvider?: string,
): ResolvedWorkerTarget {
  const r = config.router || {};
  const rawPrimary = r.primaryProvider || "google-ai-ultra";
  const consumerOAuth = new Set(r.consumerOAuthProviders ?? ["google-ai-ultra", "antigravity"]);
  const apiProvider = r.apiProvider || "google";
  const apiAllowed =
    turnSource === "automation_api" &&
    !consumerOAuth.has(apiProvider) &&
    isProviderAllowed(apiProvider, config).allowed;
  const googleAllowed =
    turnSource === "human" &&
    rawPrimary.startsWith("google") &&
    isProviderAllowed(rawPrimary, config).allowed;
  const effectiveGoogleProvider = apiAllowed ? apiProvider : rawPrimary;
  const gNeon = r.primaryOrchestratorModel || r.primaryHeavyModel || "gemini-4-neon";
  const gHydrogen = apiAllowed ? r.apiDailyModel || r.primaryDailyModel || "gemini-4-hydrogen" : r.primaryDailyModel || "gemini-4-hydrogen";
  const gFast = apiAllowed ? r.apiFastModel || r.primaryFastModel || "gemini-3.5-flash-lite" : r.primaryFastModel || "gemini-3.5-flash-lite";
  const allowGoogleWorker = apiAllowed || googleAllowed;

  const workerProvider = r.workerProvider || "openai-codex";
  const wSol = r.workerModel || "gpt-6.2-sol";
  const wTerra = r.workerStructuredModel || "gpt-6.1-terra";
  const wLuna = r.workerFastModel || "gpt-6-luna";

  const localProvider = r.localProvider || "lmstudio";
  const localModel = r.localModel || "qwen3.5-9b";
  const judgeModel = r.judgeModel || "gpt-6.3-astra";

  let target: ResolvedWorkerTarget;
  switch (role) {
    case "codex":
      target = {
        role,
        provider: workerProvider,
        modelId: wSol,
        thinkingLevel: thinkingOverride || "high",
        readOnly: false,
      };
      break;
    case "google":
      target = allowGoogleWorker
        ? {
            role,
            provider: effectiveGoogleProvider,
            modelId: gHydrogen,
            thinkingLevel: thinkingOverride || "high",
            readOnly: false,
          }
        : {
            role,
            provider: workerProvider,
            modelId: wTerra,
            thinkingLevel: thinkingOverride || "high",
            readOnly: false,
          };
      break;
    case "structured":
      target = {
        role,
        provider: workerProvider,
        modelId: wTerra,
        thinkingLevel: thinkingOverride || "high",
        readOnly: false,
      };
      break;
    case "fast":
    case "scout":
      target = allowGoogleWorker
        ? {
            role,
            provider: effectiveGoogleProvider,
            modelId: gFast,
            thinkingLevel: thinkingOverride || "low",
            readOnly: role === "scout",
          }
        : {
            role,
            provider: workerProvider,
            modelId: wLuna,
            thinkingLevel: thinkingOverride || "medium",
            readOnly: role === "scout",
          };
      break;
    case "review":
      // Cross-vendor read-only review: when parent is Codex, use Google (Ultra on human turns, Paid API on wakes);
      // when parent is Google/unknown, use Codex.
      if (parentProvider === workerProvider) {
        if (googleAllowed) {
          target = {
            role,
            provider: rawPrimary,
            modelId: gNeon,
            thinkingLevel: thinkingOverride || "high",
            readOnly: true,
          };
        } else if (!consumerOAuth.has(apiProvider) && isProviderAllowed(apiProvider, config).allowed) {
          target = {
            role,
            provider: apiProvider,
            modelId: r.apiHeavyModel || gNeon,
            thinkingLevel: thinkingOverride || "high",
            readOnly: true,
          };
        } else {
          target = {
            role,
            provider: workerProvider,
            modelId: wSol,
            thinkingLevel: thinkingOverride || "high",
            readOnly: true,
          };
        }
      } else {
        target = {
          role,
          provider: workerProvider,
          modelId: wSol,
          thinkingLevel: thinkingOverride || "high",
          readOnly: true,
        };
      }
      break;
    case "local":
      target = {
        role,
        provider: localProvider,
        modelId: localModel,
        thinkingLevel: thinkingOverride || "off",
        readOnly: false,
      };
      break;
  }

  if (target.modelId === judgeModel) {
    throw new Error(
      `Piaduct delegate refuses to auto-dispatch manual-only judge model "${judgeModel}". Use /router judge manually.`,
    );
  }

  const gate = isProviderAllowed(target.provider, config);
  if (!gate.allowed) {
    throw new Error(gate.reason || `Provider "${target.provider}" is blocked in this profile.`);
  }

  return target;
}

/** Build deterministic CLI args for an isolated headless Pi worker. */
export function buildSubagentArgs(params: {
  target: ResolvedWorkerTarget;
  task: string;
  allowMcp?: boolean;
}): string[] {
  const { target, task, allowMcp = false } = params;
  const modelSpec = `${target.provider}/${target.modelId}:${target.thinkingLevel}`;
  const args = [
    "-p",
    "--no-session",
    "--mode",
    "json",
    "--model",
    modelSpec,
    // Prevent recursive subagent fork bombs.
    "--exclude-tools",
    "delegate",
    // Keep worker prompt lean (no HarnessTax from skill catalogs).
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
  ];
  if (target.readOnly) {
    args.push("--tools", "read,grep,find,ls");
  }
  if (!allowMcp) {
    args.push("--no-mcp");
  }
  args.push("--", task);
  return args;
}

/** Extract final assistant text and usage metrics from `pi --mode json` JSONL stdout. */
export function parseSubagentJsonl(stdout: string): SubagentParsedResult {
  let turns = 0;
  let lastText = "";
  let lastError: string | undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cost = 0;
  let parsedAny = false;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: any;
    try {
      ev = JSON.parse(trimmed);
      parsedAny = true;
    } catch {
      continue;
    }
    const msg = ev?.type === "message_end" ? ev.message : ev?.role === "assistant" ? ev : null;
    if (msg?.role !== "assistant") continue;
    turns += 1;
    if (msg.stopReason === "error" && msg.errorMessage) {
      lastError = String(msg.errorMessage);
    }
    if (msg.usage) {
      input += Number(msg.usage.input || 0);
      output += Number(msg.usage.output || 0);
      cacheRead += Number(msg.usage.cacheRead || 0);
      cost += Number(msg.usage.cost?.total ?? msg.usage.cost ?? 0);
    }
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n")
        .trim();
      if (text) lastText = text;
    }
  }

  if (!parsedAny) {
    return { text: stdout.trim(), turns: 0 };
  }

  return {
    text: lastText,
    turns,
    error: lastError,
    usage: turns > 0 ? { input, output, cacheRead, cost } : undefined,
  };
}

function resolvePiBinary(): string {
  const envBin = process.env.PI_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const localBin = path.join(os.homedir(), ".local", "bin", "pi");
  if (fs.existsSync(localBin)) return localBin;
  return "pi";
}

function capOutput(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const head = text.slice(0, Math.floor(MAX_RESULT_CHARS * 0.6));
  const tail = text.slice(-Math.floor(MAX_RESULT_CHARS * 0.35));
  return `${head}\n\n... [delegate: truncated ${text.length - head.length - tail.length} chars] ...\n\n${tail}`;
}

export function registerPiaductDelegate(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  turnCtx?: PiaductTurnContext,
  opts?: { onUsage?: (entry: ModelUsageInput) => void },
): void {
  // Never register delegate inside a delegated worker process.
  if (process.env.PIADUCT_SUBAGENT === "1") return;
  const maxConcurrentDelegates = Math.min(
    5,
    Math.max(1, config.maxConcurrentDelegates ?? (Number(process.env.PIADUCT_MAX_CONCURRENT_DELEGATES) || 3)),
  );
  let activeDelegates = 0;

  const runWorker = async (params: {
    role: WorkerRole;
    task: string;
    cwd?: string;
    thinking?: WorkerThinking;
    timeoutSec?: number;
    parentProvider?: string;
    signal?: AbortSignal;
    onUpdate?: (update: any) => void;
    workBaseCwd: string;
  }): Promise<{ text: string; details: Record<string, unknown>; isError: boolean }> => {
    if (activeDelegates >= maxConcurrentDelegates) {
      return {
        text: `[delegate] Concurrency limit reached (${activeDelegates}/${maxConcurrentDelegates} active delegates). Wait for an active delegate to finish before spawning more.`,
        details: { activeDelegates, maxConcurrentDelegates },
        isError: true,
      };
    }
    const turnSource = turnCtx?.turnSource ?? "human";
    const target = resolveWorkerTarget(
      params.role,
      config,
      params.thinking,
      turnSource,
      params.parentProvider,
    );
    const args = buildSubagentArgs({ target, task: params.task });
    const workDir = params.cwd ? path.resolve(params.workBaseCwd, params.cwd) : params.workBaseCwd;
    const timeoutMs = Math.min(Math.max(Number(params.timeoutSec || 300), 10), 900) * 1000;
    const piBin = resolvePiBinary();
    const label = `${target.role} (${target.provider}/${target.modelId}:${target.thinkingLevel})`;

    activeDelegates += 1;
    params.onUpdate?.({
      content: [{ type: "text", text: `Running ${label} in ${workDir}...` }],
      details: { target, workDir, activeDelegates, maxConcurrentDelegates },
    });

    return await new Promise((resolvePromise) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let aborted = false;

      const child = spawn(piBin, args, {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PIADUCT_SUBAGENT: "1",
        },
      });

      const killChild = () => {
        if (child.killed) return;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 3000).unref();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);
      timer.unref();

      const onAbort = () => {
        aborted = true;
        killChild();
      };
      if (params.signal?.aborted) onAbort();
      else params.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      const finish = (exitCode: number | null, errMsg?: string) => {
        if (settled) return;
        settled = true;
        activeDelegates = Math.max(0, activeDelegates - 1);
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);

        const parsed = parseSubagentJsonl(stdout);
        if (parsed.usage) {
          opts?.onUsage?.({
            provider: target.provider,
            modelId: target.modelId,
            turns: parsed.turns,
            input: parsed.usage.input,
            output: parsed.usage.output,
            cacheRead: parsed.usage.cacheRead,
            costUsd: parsed.usage.cost,
          });
        }
        const usageStr = parsed.usage
          ? `turns=${parsed.turns} in=${parsed.usage.input} out=${parsed.usage.output} cache=${parsed.usage.cacheRead} $${parsed.usage.cost.toFixed(4)}`
          : `turns=${parsed.turns}`;

        if (aborted) {
          resolvePromise({
            text: `[delegate:${label}] Aborted.`,
            details: { target, exitCode, aborted: true },
            isError: true,
          });
          return;
        }

        if (timedOut) {
          resolvePromise({
            text: `[delegate:${label}] Timed out after ${timeoutMs / 1000}s.\n${capOutput(parsed.text || stderr)}`,
            details: { target, exitCode, timedOut: true },
            isError: true,
          });
          return;
        }

        const failed = Boolean(errMsg || parsed.error || (exitCode !== null && exitCode !== 0));
        const body = parsed.text || parsed.error || errMsg || stderr.trim() || "(no output)";
        const header = `[delegate:${label} | ${usageStr}${failed ? ` | exit=${exitCode ?? "err"}` : ""}]`;
        resolvePromise({
          text: `${header}\n${capOutput(body)}`,
          details: { target, exitCode, usage: parsed.usage, error: parsed.error || errMsg },
          isError: failed,
        });
      };

      child.on("error", (err) => finish(null, err.message));
      child.on("close", (code) => finish(code));
    });
  };

  pi.registerTool({
    name: "delegate",
    label: "Delegate to worker",
    description:
      "Delegate a focused, self-contained subtask to an isolated Pi worker subprocess on the Piaduct model grid: " +
      "codex (gpt-6.2-sol code executor), google (gemini-4-hydrogen daily worker), structured (gpt-6.1-terra), " +
      "fast (flash-lite / gpt-6-luna), scout (read-only recon), review (read-only cross-vendor second opinion), or local (LM Studio). " +
      "Workers inherit profile guardrails and never invoke gpt-6.3-astra.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["role", "task"],
      properties: {
        role: {
          type: "string",
          enum: ["codex", "google", "structured", "fast", "scout", "review", "local"],
          description: "Worker tier to run the subtask on.",
        },
        task: {
          type: "string",
          description: "Self-contained instructions, target file paths, and acceptance criteria.",
        },
        cwd: {
          type: "string",
          description: "Working directory for the worker (defaults to current cwd).",
        },
        thinking: {
          type: "string",
          enum: ["off", "low", "medium", "high", "xhigh"],
          description: "Optional reasoning level override.",
        },
        timeoutSec: {
          type: "number",
          minimum: 10,
          maximum: 900,
          description: "Timeout in seconds (default 300, max 900).",
        },
      },
    } as any,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const parentProvider =
        ctx.model?.provider && ctx.model.provider !== "piaduct"
          ? ctx.model.provider
          : turnCtx?.lastProvider;
      const res = await runWorker({
        role: params.role as WorkerRole,
        task: params.task,
        cwd: params.cwd,
        thinking: params.thinking as WorkerThinking | undefined,
        timeoutSec: params.timeoutSec,
        parentProvider,
        signal,
        onUpdate,
        workBaseCwd: ctx.cwd,
      });
      return {
        content: [{ type: "text", text: res.text }],
        details: res.details,
        ...(res.isError ? { isError: true } : {}),
      };
    },
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("second-opinion", {
      description: "Run a read-only cross-vendor second opinion worker on a prompt/diff: /second-opinion <question>",
      handler: async (args, ctx) => {
        const prompt = String(args || "").trim();
        if (!prompt) {
          ctx.ui?.notify?.("Usage: /second-opinion <question or file paths to review>", "warning");
          return;
        }
        const parentProvider =
          ctx.model?.provider && ctx.model.provider !== "piaduct"
            ? ctx.model.provider
            : turnCtx?.lastProvider;
        const res = await runWorker({
          role: "review",
          task: prompt,
          parentProvider,
          workBaseCwd: (ctx as any)?.cwd || process.cwd(),
        });
        ctx.ui?.notify?.(res.text, res.isError ? "warning" : "info");
        if (typeof (pi as any).sendMessage === "function") {
          (pi as any).sendMessage({
            customType: "piaduct-second-opinion",
            content: res.text,
            display: true,
          });
        }
      },
    });
  }
}
