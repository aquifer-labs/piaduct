// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { collectHostScratchpadDirs } from "../lib/hosts/index.ts";
import { resolveLocale } from "../lib/i18n.ts";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";
import {
  collectOsMemorySnapshot,
  evaluateResourceAdmission,
  formatResourceReport,
} from "../lib/resource-guard.ts";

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

/** Remove stale `.log` spill files older than maxAgeMs or exceeding maxFiles (oldest first). */
export function pruneOldSpillFiles(
  spillDir: string,
  opts: { maxAgeMs?: number; maxFiles?: number; nowMs?: number } = {},
): number {
  const maxAgeMs = opts.maxAgeMs ?? 48 * 3600_000;
  const maxFiles = opts.maxFiles ?? 200;
  const nowMs = opts.nowMs ?? Date.now();
  let names: string[];
  try {
    names = fs.readdirSync(spillDir);
  } catch {
    return 0;
  }

  const kept: Array<{ filePath: string; mtimeMs: number }> = [];
  let deleted = 0;

  for (const name of names) {
    if (!name.endsWith(".log")) continue;
    const filePath = path.join(spillDir, name);
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) continue;
      if (nowMs - st.mtimeMs > maxAgeMs) {
        fs.unlinkSync(filePath);
        deleted += 1;
      } else {
        kept.push({ filePath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore concurrent deletion or unreadable entries.
    }
  }

  if (kept.length > maxFiles) {
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of kept.slice(0, kept.length - maxFiles)) {
      try {
        fs.unlinkSync(item.filePath);
        deleted += 1;
      } catch {
        // Ignore concurrent deletion.
      }
    }
  }

  return deleted;
}

/** Remove stale entries inside a Piaduct-managed `.../piaduct/scratch` directory. */
export function pruneOldScratchEntries(
  scratchDir: string,
  opts: { maxAgeMs?: number; nowMs?: number } = {},
): number {
  const maxAgeMs = opts.maxAgeMs ?? 48 * 3600_000;
  const nowMs = opts.nowMs ?? Date.now();
  const resolved = path.resolve(scratchDir || "");
  if (
    path.basename(resolved) !== "scratch" ||
    path.basename(path.dirname(resolved)) !== "piaduct"
  ) {
    return 0;
  }

  let names: string[];
  try {
    names = fs.readdirSync(resolved);
  } catch {
    return 0;
  }

  let deleted = 0;
  for (const name of names) {
    const entryPath = path.join(resolved, name);
    try {
      const st = fs.lstatSync(entryPath);
      if (nowMs - st.mtimeMs > maxAgeMs) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        deleted += 1;
      }
    } catch {
      // Ignore concurrent cleanup or permission errors.
    }
  }
  return deleted;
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
    pruneOldSpillFiles(spillDir);
    if (
      process.env.PIADUCT_SCRATCHPAD_DIR?.trim() &&
      collectHostScratchpadDirs(process.env, config).length === 0
    ) {
      pruneOldScratchEntries(process.env.PIADUCT_SCRATCHPAD_DIR.trim());
    }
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

  pi.registerCommand("resources", {
    description: "Show OS-native RAM, VM pressure level, swap, and agent-tree RSS status",
    async handler(_args, ctx) {
      const snap = collectOsMemorySnapshot();
      const verdict = evaluateResourceAdmission({ snapshot: snap });
      const report = formatResourceReport(verdict, resolveLocale(config.locale), config.localeDir);
      ctx.ui?.notify?.(report, verdict.safe ? "info" : "warning");
    },
  });
}
