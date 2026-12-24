// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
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
  if (text.length <= maxChars) {
    return { text };
  }

  privateDirectory(spillDir);
  const spilledPath = writeSpill(spillDir, toolCallId, text);
  return { spilledPath, text: spillPreview(text, maxChars, `[Piaduct: full output at ${spilledPath}]`) };
}

function spillPreview(text: string, limit: number, notice: string): string {
  const available = limit - notice.length - 4;
  if (available < 1 || !text) return notice.slice(0, limit);
  if (text.length <= available) return `${notice}\n\n${text}`;
  const head = Math.ceil(available * 0.6);
  const tail = available - head;
  return `${text.slice(0, head)}\n\n${notice}\n\n${tail ? text.slice(-tail) : ""}`;
}

function privateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Spill directory must be private");
  }
}

function writeSpill(dir: string, callId: string, text: string): string {
  const safeId = callId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
  const file = path.join(dir, `${safeId}-${randomUUID()}.log`);
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return file;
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

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SENSITIVE_READ_PATH = /(?:^|[\\/])\.|credential|secret|password|token|keychain|auth|approval|vault|cookie|\.(?:env|pem|key|p12|pfx)$/i;
const METADATA_KEY = /^(?:error.*|code|message|status|.*count|total|offset|limit|truncated|page.*|pagination|.*cursor|has_?more|next|previous|evidence(?:_?ids?)?)$/i;
type Structured = NonNullable<ToolResultEventResult["structuredContent"]>;

function readCachePath(event: ToolResultEvent, cwd: string): string | undefined {
  const input = event.input?.path;
  if (event.toolName !== "read" || event.isError || typeof input !== "string" || SENSITIVE_READ_PATH.test(input)) return;
  try {
    const file = fs.realpathSync(path.resolve(cwd, input));
    const relative = path.relative(fs.realpathSync(cwd), file);
    if (!relative || path.isAbsolute(relative) || SENSITIVE_READ_PATH.test(relative) || !fs.statSync(file).isFile()) return;
    return file;
  } catch {
    return;
  }
}

function structuredMetadata(value: Structured | null): Record<string, Structured | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key]) => METADATA_KEY.test(key)));
}

export function registerPiaductBudgetMeter(pi: ExtensionAPI, config: PiaductProfileConfig): void {
  const configuredMax = config.toolResultMaxChars ?? 24_000;
  const maxChars = Number.isSafeInteger(configuredMax) && configuredMax >= 0 ? configuredMax : 24_000;
  const spillRoot = path.resolve(process.env.PIADUCT_SPILL_DIR?.trim() || path.join(os.tmpdir(), "piaduct-spill"));
  let fallbackSessionId = randomUUID();
  const readSpills = new Map<string, string>();
  let remaining = maxChars;
  let activeScope = "";
  const scopeFor = (ctx: ExtensionContext) => {
    const boundary = path.join(spillRoot, digest(JSON.stringify([
      config.profileKind, config.profileName, process.env.PI_CODING_AGENT_DIR, path.resolve(ctx.cwd || "."),
    ])));
    const session = ctx.sessionManager?.getSessionId?.() || fallbackSessionId;
    const directory = path.join(boundary, digest(session));
    if (activeScope !== directory) {
      activeScope = directory;
      readSpills.clear();
      remaining = maxChars;
    }
    return { boundary, directory };
  };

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
    fallbackSessionId = randomUUID();
    remaining = maxChars;
    readSpills.clear();
    const { directory, boundary } = scopeFor(ctx);
    try {
      if (fs.existsSync(boundary)) {
        privateDirectory(spillRoot);
        privateDirectory(boundary);
        for (const entry of fs.readdirSync(boundary, { withFileTypes: true })) {
          if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
          const sessionDir = path.join(boundary, entry.name);
          privateDirectory(sessionDir);
          pruneOldSpillFiles(sessionDir);
          if (sessionDir !== directory && fs.readdirSync(sessionDir).length === 0) fs.rmdirSync(sessionDir);
        }
      }
    } catch {
      // Another process may have cleaned an empty session directory.
    }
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
    remaining = maxChars;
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

  // Treat any tool outside the built-in read-only set as a potential writer.
  pi.on("tool_call", async (event) => {
    if (!READ_ONLY_TOOLS.has(event.toolName)) readSpills.clear();
  });

  pi.on("tool_result", async (event: ToolResultEvent, ctx): Promise<ToolResultEventResult | undefined> => {
    const { directory, boundary } = scopeFor(ctx);
    if (!READ_ONLY_TOOLS.has(event.toolName)) readSpills.clear();
    const blocks = event.content.flatMap((block, index) =>
      block.type === "text" ? [{ index, text: block.text }] : [],
    );
    const structured = JSON.stringify(event.structuredContent);
    const candidates = structured === undefined ? blocks : [...blocks, { index: -1, text: structured }];
    let keptSize = candidates.reduce((size, item) => size + item.text.length, 0);
    if (keptSize <= remaining) {
      remaining -= keptSize;
      return;
    }

    // Reserve room for metadata and the spill reference, then retain as many smaller blocks as fit.
    const retainLimit = Math.max(0, remaining - 512);
    const offloaded = new Set<number>();
    const spilledBlocks: typeof blocks = [];
    for (const item of candidates.sort((a, b) => b.text.length - a.text.length)) {
      if (keptSize <= retainLimit) break;
      offloaded.add(item.index);
      keptSize -= item.text.length;
      if (item.index >= 0) spilledBlocks.push(item);
    }
    const structuredSpilled = offloaded.has(-1);
    const metadata = structuredSpilled ? structuredMetadata(event.structuredContent ?? null) : undefined;
    const spillBody = JSON.stringify({
      blocks: spilledBlocks,
      ...(structuredSpilled ? { structuredContent: event.structuredContent } : {}),
    });
    let spillPath: string | undefined;
    try {
      privateDirectory(spillRoot);
      privateDirectory(boundary);
      privateDirectory(directory);
      const cachePath = !structuredSpilled && structured === undefined && readCachePath(event, ctx.cwd || ".");
      const cacheKey = cachePath ? digest(cachePath + "\0" + spillBody) : undefined;
      const cached = cacheKey && readSpills.get(cacheKey);
      spillPath = cached && fs.lstatSync(cached, { throwIfNoEntry: false })?.isFile() ? cached : writeSpill(directory, event.toolCallId, spillBody);
      if (cacheKey) {
        readSpills.delete(cacheKey);
        readSpills.set(cacheKey, spillPath);
        const oldest = readSpills.keys().next().value;
        if (readSpills.size > 32 && oldest !== undefined) readSpills.delete(oldest);
      }
    } catch {
      // Preserve the aggregate limit even if storage is unavailable.
    }

    const content = event.content.filter((_block, index) => !offloaded.has(index));
    let structuredContent = structuredSpilled ? undefined : event.structuredContent;
    let available = remaining - keptSize;
    if (metadata) {
      const retained: typeof metadata = {};
      for (const [key, value] of Object.entries(metadata)) {
        const candidate = { ...retained, [key]: value };
        if (JSON.stringify(candidate).length <= Math.max(0, available - 256)) retained[key] = value;
      }
      if (Object.keys(retained).length) {
        structuredContent = retained;
        available -= JSON.stringify(retained).length;
      }
    }
    const notice = spillPath ? `[Piaduct: full tool output at ${spillPath}]` : "[Piaduct: tool output exceeded budget and could not be saved]";
    const preview = available > 0 ? spillPreview(spilledBlocks[0]?.text || "", available, notice) : "";
    if (preview) content.push({ type: "text", text: preview });
    remaining = available - preview.length;
    return {
      content,
      structuredContent,
      details: {
        ...(event.details && typeof event.details === "object" && !Array.isArray(event.details)
          ? event.details : { originalDetails: event.details }),
        piaductOutput: { spillPath, ...(metadata ? { metadata } : {}) },
      },
    };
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
