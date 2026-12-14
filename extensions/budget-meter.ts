// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";

export interface MeterState {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  startedAtMs: number;
}

export function formatMeterStatus(state: MeterState, nowMs = Date.now()): string {
  const totalIn = state.inputTokens + state.cacheReadTokens;
  const cachePct = totalIn > 0 ? Math.round((state.cacheReadTokens / totalIn) * 100) : 0;
  const elapsedSec = Math.max(0, Math.floor((nowMs - state.startedAtMs) / 1000));
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  const elapsed = mins > 0 ? `${mins}m${String(secs).padStart(2, "0")}s` : `${secs}s`;
  const cost = state.costUsd > 0 ? ` $${state.costUsd.toFixed(3)}` : "";
  return `t:${state.turns} in:${state.inputTokens} out:${state.outputTokens} cache:${cachePct}%${cost} ${elapsed}`;
}

/** Spill oversized tool output to a private 0600 file and return a clean head+tail digest. */
export function compactToolOutputText(
  text: string,
  maxChars: number,
  spillDir: string,
  toolCallId: string,
): { text: string; spilledPath?: string } {
  if (text.length <= maxChars || maxChars < 2000) {
    return { text };
  }

  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  const safeId = toolCallId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "output";
  const filePath = path.join(spillDir, `${Date.now()}-${safeId}.log`);
  fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });

  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.floor(maxChars * 0.35);
  const omitted = text.length - headLen - tailLen;
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);

  return {
    spilledPath: filePath,
    text: `${head}\n\n... [piaduct: truncated ${omitted} chars; full output saved at ${filePath}] ...\n\n${tail}`,
  };
}

export function registerPiaductBudgetMeter(pi: ExtensionAPI, config: PiaductProfileConfig): void {
  const maxChars = config.toolResultMaxChars ?? 24_000;
  const spillDir =
    process.env.PIADUCT_SPILL_DIR?.trim() || path.join(os.tmpdir(), "piaduct-spill");

  const state: MeterState = {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    startedAtMs: Date.now(),
  };

  const syncMeter = (ctx: ExtensionContext) => {
    try {
      ctx.ui?.setStatus?.("piaduct-meter", formatMeterStatus(state));
    } catch {
      // Ignore UI errors in headless/pre-theme initialization.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    state.startedAtMs = Date.now();
    syncMeter(ctx);
  });

  pi.on("turn_start", async (_event, ctx) => {
    state.turns += 1;
    syncMeter(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as any;
    if (msg?.role === "assistant" && msg?.usage) {
      const u = msg.usage;
      state.inputTokens += Number(u.input || u.inputTokens || 0);
      state.outputTokens += Number(u.output || u.outputTokens || 0);
      state.cacheReadTokens += Number(u.cacheRead || u.cacheReadTokens || 0);
      if (typeof u.cost?.total === "number") {
        state.costUsd += u.cost.total;
      } else if (typeof u.cost === "number") {
        state.costUsd += u.cost;
      }
      syncMeter(ctx);
    }
  });

  pi.on("tool_result", async (event: ToolResultEvent) => {
    if (event.toolName !== "bash" && event.toolName !== "read") return;
    if (!Array.isArray(event.content) || event.content.length === 0) return;

    let changed = false;
    const nextContent = event.content.map((block) => {
      if (block.type !== "text" || typeof block.text !== "string") return block;
      if (block.text.length <= maxChars) return block;
      const compacted = compactToolOutputText(block.text, maxChars, spillDir, event.toolCallId);
      changed = true;
      return { ...block, text: compacted.text };
    });

    if (changed) {
      return {
        content: nextContent,
        ...(event.structuredContent !== undefined
          ? { structuredContent: event.structuredContent }
          : {}),
      };
    }
  });
}
