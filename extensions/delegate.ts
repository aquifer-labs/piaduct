// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveHostAdapters } from "../lib/hosts/index.ts";
import { createTranslator, resolveLocale } from "../lib/i18n.ts";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";
import {
  isApiOnlyTurn, isTurnProviderAllowed, modelHasAuth,
  type MinimalModelRegistry, type PiaductTurnContext, type TurnSource,
} from "./router.ts";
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
const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;

export interface ExplicitModelOverride {
  provider?: string;
  model?: string;
  registry?: MinimalModelRegistry;
}

/** Resolve a Piaduct worker role (or explicit model override) to a policy-compliant provider/model/thinking tuple. */
export function resolveWorkerTarget(
  role: WorkerRole,
  config: PiaductProfileConfig,
  thinkingOverride?: WorkerThinking,
  turnSource: TurnSource = "human",
  parentProvider?: string,
  explicit?: ExplicitModelOverride,
  registry = explicit?.registry,
  apiOnly = isApiOnlyTurn(config, turnSource),
): ResolvedWorkerTarget {
  const r = config.router || {};
  const rawPrimary = r.primaryProvider || "google-ai-ultra";
  const apiProvider = r.apiProvider || "google";
  const judgeModel = r.judgeModel || "gpt-6.3-astra";
  const locale = resolveLocale(config.locale);
  const t = createTranslator(locale, config.localeDir);

  const rawExpModel = explicit?.model?.trim();
  const slashIdx = rawExpModel && rawExpModel.includes("/") ? rawExpModel.indexOf("/") : -1;
  const expProvider =
    explicit?.provider?.trim() || (slashIdx !== -1 ? rawExpModel!.slice(0, slashIdx) : undefined);
  const expModelId = slashIdx !== -1 ? rawExpModel!.slice(slashIdx + 1) : rawExpModel;

  const validate = (target: ResolvedWorkerTarget) => {
    const { provider, modelId } = target;
    if (modelId === judgeModel) {
      throw new Error(
        `Piaduct delegate refuses to auto-dispatch manual-only judge model "${judgeModel}". Use /router judge manually.`,
      );
    }
    const gate = isTurnProviderAllowed(provider, config, turnSource, apiOnly);
    if (!gate.allowed) throw new Error(gate.reason);
    if (registry && (expProvider || expModelId || turnSource !== "human")) {
      const found = registry.find(provider, modelId);
      if (!found || !modelHasAuth(registry, found, turnSource, apiOnly)) {
        const available = registry.getAvailable?.()
          .filter((model) => isTurnProviderAllowed(model.provider, config, turnSource, apiOnly).allowed)
          .map((model) => `${model.provider}/${model.id}`).slice(0, 12).join(", ") || "none";
        throw new Error(t("delegate.unavailable_model", { model: `${provider}/${modelId}`, available }));
      }
    }
    return target;
  };

  const gNeon = r.primaryOrchestratorModel || r.primaryHeavyModel || "gemini-4-neon";
  const gHelium = r.primaryDailyModel || "gemini-4-helium";
  const gFast = r.primaryFastModel || "gemini-3.5-flash-lite";
  const workerProvider = r.workerProvider || "openai-codex";
  const readOnly = role === "scout" || role === "review";
  const fast = role === "scout" || role === "fast";
  const apiModel = fast ? r.apiFastModel || gFast :
    role === "google" ? r.apiDailyModel || gHelium : r.apiHeavyModel || gNeon;

  if (expProvider || expModelId) {
    const provider = expProvider || (apiOnly || !rawPrimary.startsWith("google") ? apiProvider : rawPrimary);
    return validate({
      role,
      provider,
      modelId: expModelId || (provider === apiProvider ? apiModel :
        provider.startsWith("google") ? gNeon : r.workerModel || "gpt-6.2-sol"),
      thinkingLevel: thinkingOverride || "high",
      readOnly,
    });
  }
  if (apiOnly && role !== "local") {
    return validate({
      role, provider: apiProvider, modelId: apiModel,
      thinkingLevel: thinkingOverride || (fast ? "low" : "high"), readOnly,
    });
  }
  const googleAllowed = rawPrimary.startsWith("google") &&
    isTurnProviderAllowed(rawPrimary, config, turnSource, apiOnly).allowed &&
    turnSource === "human";

  const wSol = r.workerModel || "gpt-6.2-sol";
  const wTerra = r.workerStructuredModel || "gpt-6.1-terra";
  const wLuna = r.workerFastModel || "gpt-6-luna";

  const localProvider = r.localProvider || "lmstudio";
  const localModel = r.localModel || "qwen3.5-9b";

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
      target = googleAllowed
        ? {
            role,
            provider: rawPrimary,
            modelId: gHelium,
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
      target = googleAllowed
        ? {
            role,
            provider: rawPrimary,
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
        } else if (isTurnProviderAllowed(apiProvider, config, turnSource, apiOnly).allowed) {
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

  return validate(target);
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

/** Consume worker output one JSONL record at a time, retaining only the latest assistant result. */
export function createSubagentJsonlDecoder() {
  const decoder = new StringDecoder("utf8");
  const usage = { input: 0, output: 0, cacheRead: 0, cost: 0 };
  let turns = 0;
  let lastText = "";
  let error: string | undefined;
  let parsedAny = false;
  let fallback = "";
  let pending: string | undefined = "";

  const parseLine = (line: string) => {
    if (!line.trimStart().startsWith("{")) return;
    let ev: any;
    try {
      ev = JSON.parse(line);
      parsedAny = true;
      fallback = "";
    } catch {
      return;
    }
    const msg = ev?.type === "message_end" ? ev.message : ev;
    if (msg?.role !== "assistant") return;
    turns += 1;
    if (msg.stopReason === "error" && msg.errorMessage) error = capOutput(String(msg.errorMessage));
    if (msg.usage) {
      usage.input += Number(msg.usage.input || 0);
      usage.output += Number(msg.usage.output || 0);
      usage.cacheRead += Number(msg.usage.cacheRead || 0);
      usage.cost += Number(msg.usage.cost?.total ?? msg.usage.cost ?? 0);
    }
    if (!Array.isArray(msg.content)) return;
    const text = msg.content
      .filter((block: any) => block?.type === "text" && typeof block.text === "string")
      .map((block: any) => block.text).join("\n").trim();
    if (text) lastText = capOutput(text);
  };

  const feed = (text: string) => {
    if (!parsedAny && fallback.length < MAX_RESULT_CHARS) {
      fallback += text.slice(0, MAX_RESULT_CHARS - fallback.length);
    }
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      if (pending !== undefined) {
        pending = pending.length + end - start <= MAX_JSONL_LINE_CHARS
          ? pending + text.slice(start, end)
          : undefined;
      }
      if (newline < 0) break;
      if (pending) parseLine(pending);
      pending = "";
      start = newline + 1;
    }
  };

  return {
    write(chunk: Buffer) { feed(decoder.write(chunk)); },
    end(): SubagentParsedResult {
      feed(decoder.end());
      if (pending) parseLine(pending);
      pending = "";
      if (!parsedAny) return { text: fallback.trim(), turns: 0 };
      return { text: lastText, turns, error, usage: turns ? usage : undefined };
    },
  };
}

export function parseSubagentJsonl(stdout: string): SubagentParsedResult {
  const decoder = createSubagentJsonlDecoder();
  decoder.write(Buffer.from(stdout));
  return decoder.end();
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

  // Report active delegate workers to enabled host liveness registries (e.g. Orca) so chats aren't killed mid-delegate.
  let releaseLiveness: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    releaseLiveness?.();
    releaseLiveness = undefined;
    const sm = (ctx as any)?.sessionManager;
    const sessionId = sm?.getSessionId?.();
    const sessionFile = sm?.getSessionFile?.();
    for (const adapter of resolveHostAdapters(config)) {
      if (!adapter.registerLiveness) continue;
      const releaser = adapter.registerLiveness({
        profileName: config.profileName,
        sessionId,
        sessionFile,
        isActive: () => activeDelegates > 0,
      });
      if (releaser) {
        releaseLiveness = releaser;
        break;
      }
    }
  });
  pi.on("session_shutdown", async () => {
    try {
      releaseLiveness?.();
    } catch {
      // ignore
    }
    releaseLiveness = undefined;
  });

  const runWorker = async (params: {
    role: WorkerRole;
    task: string;
    cwd?: string;
    thinking?: WorkerThinking;
    provider?: string;
    model?: string;
    timeoutSec?: number;
    parentProvider?: string;
    registry?: MinimalModelRegistry;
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
    let target: ResolvedWorkerTarget;
    try {
      if (turnSource !== "human" && !params.registry) {
        throw new Error("Cannot verify credentials for an automated delegate.");
      }
      target = resolveWorkerTarget(
        params.role,
        config,
        params.thinking,
        turnSource,
        params.parentProvider,
        params.provider || params.model
          ? { provider: params.provider, model: params.model, registry: params.registry }
          : undefined,
        params.registry,
        turnCtx?.apiOnly ?? isApiOnlyTurn(config, turnSource),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        text: `[delegate] ${msg}`,
        details: { error: msg, requestedProvider: params.provider, requestedModel: params.model },
        isError: true,
      };
    }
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
      const stdout = createSubagentJsonlDecoder();
      const stderrDecoder = new StringDecoder("utf8");
      let stderr = "";
      const collectStderr = (text: string) => {
        stderr += text.slice(0, MAX_RESULT_CHARS - stderr.length);
      };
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
        stdout.write(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        collectStderr(stderrDecoder.write(chunk));
      });

      const finish = (exitCode: number | null, errMsg?: string) => {
        if (settled) return;
        settled = true;
        activeDelegates = Math.max(0, activeDelegates - 1);
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);

        collectStderr(stderrDecoder.end());
        const parsed = stdout.end();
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
      "codex (gpt-6.2-sol code executor), google (gemini-4-helium daily worker), structured (gpt-6.1-terra), " +
      "fast (flash-lite / gpt-6-luna), scout (read-only recon), review (read-only cross-vendor second opinion), or local (LM Studio). " +
      "Pass optional provider/model ONLY when a specific model is requested; Piaduct fails honestly instead of substituting another vendor if unavailable. " +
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
        provider: {
          type: "string",
          description: "Optional explicit provider override (validated against profile policy, auth, and ToS).",
        },
        model: {
          type: "string",
          description: "Optional explicit model id (or provider/model) override; fails honestly if unavailable.",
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
        provider: typeof params.provider === "string" ? params.provider : undefined,
        model: typeof params.model === "string" ? params.model : undefined,
        timeoutSec: params.timeoutSec,
        parentProvider,
        registry: (ctx as any)?.modelRegistry,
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

  const launcherOwnsSecondOpinion =
    config.launcher?.ownsSecondOpinion === true ||
    (config.launcher?.managed === true &&
      typeof (pi as { getCommands?: () => unknown }).getCommands === "function" &&
      Array.isArray((pi as { getCommands: () => unknown }).getCommands()) &&
      ((pi as { getCommands: () => Array<{ name?: unknown }> }).getCommands()).some(
        (cmd) => cmd?.name === "second-opinion",
      ));

  if (typeof pi.registerCommand === "function" && !launcherOwnsSecondOpinion) {
    pi.registerCommand("second-opinion", {
      description: "Run a read-only cross-vendor second opinion: /second-opinion [--model provider/id] <question>",
      handler: async (args, ctx) => {
        const raw = String(args || "").trim();
        let requestedModel: string | undefined;
        let prompt = raw;
        const mMatch = /^--model(?:=|\s+)(\S+)\s+([\s\S]+)$/.exec(raw);
        if (mMatch) {
          requestedModel = mMatch[1];
          prompt = mMatch[2].trim();
        }
        if (!prompt) {
          ctx.ui?.notify?.("Usage: /second-opinion [--model provider/id] <question or file paths>", "warning");
          return;
        }
        const parentProvider =
          ctx.model?.provider && ctx.model.provider !== "piaduct"
            ? ctx.model.provider
            : turnCtx?.lastProvider;
        const res = await runWorker({
          role: "review",
          task: prompt,
          model: requestedModel,
          parentProvider,
          registry: (ctx as any)?.modelRegistry,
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
