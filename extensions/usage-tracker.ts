// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";
import { parseExternalToolName } from "../lib/tool-name.ts";

export interface McpServerUsageEntry {
  calls: number;
  lastUsedAt: string;
  tools: Record<string, number>;
}

export interface CountEntry {
  calls: number;
  lastUsedAt: string;
}

export interface ModelUsageEntry {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  lastUsedAt: string;
}

export interface ModelUsageInput {
  provider: string;
  modelId: string;
  turns?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
}

export interface UsageTrackerHandle {
  recordModelUsage(entry: ModelUsageInput, nowIso?: string): void;
}

export interface UsageStore {
  version: 1;
  profile: string;
  updatedAt: string;
  mcpServers: Record<string, McpServerUsageEntry>;
  skills: Record<string, CountEntry & { invocation_id?: string }>;
  commandPatterns: Record<string, CountEntry>;
  modelUsage: Record<string, ModelUsageEntry>;
  dailyModelUsage: Record<string, Record<string, ModelUsageEntry>>;
}

export type UsageEvent =
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "skill"; name: string; invocation_id?: string }
  | { kind: "command"; signature: string };

const MAX_COMMAND_PATTERNS = 100;
const MAX_DAILY_MODEL_DAYS = 30;

export function createEmptyUsageStore(profileName: string, nowIso = new Date().toISOString()): UsageStore {
  return {
    version: 1,
    profile: profileName,
    updatedAt: nowIso,
    mcpServers: {},
    skills: {},
    commandPatterns: {},
    modelUsage: {},
    dailyModelUsage: {},
  };
}

export function resolveUsageFilePath(
  profileName: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.PIADUCT_USAGE_FILE?.trim();
  if (override) return override;
  const safeProfile = (profileName || "default").replace(/[^a-zA-Z0-9._-]/g, "-");
  return path.join(os.homedir(), ".local", "state", "piaduct", `usage-${safeProfile}.json`);
}

/** Extract skill directory name from flat or grouped `.../skills/.../<name>/SKILL.md` paths (`/` or `\`). */
export function extractSkillNameFromPath(filePath: string): string | undefined {
  if (!filePath) return undefined;
  const norm = filePath.replace(/\\/g, "/").trim();
  const match = /(?:^|\/)skills\/(?:[a-zA-Z0-9._-]+\/)*([a-zA-Z0-9._-]+)\/SKILL\.md$/i.exec(norm);
  return match?.[1];
}

/** Parse external tool identifiers (`mcp__<server>__<tool>` or `<server>/<tool>`) for usage accounting. */
export function extractMcpToolRef(toolName: string): { server: string; tool: string } | undefined {
  return parseExternalToolName(toolName);
}

/** Extract normalized `cmd [subcmd]` signature without flags, paths, URLs, or secrets. */
export function extractCommandSignature(command: string): string | undefined {
  if (!command || !command.trim()) return undefined;
  const firstSegment = command.trim().split(/[|;&\n]/)[0]?.trim() || "";
  if (!firstSegment) return undefined;

  const tokens = firstSegment.split(/\s+/);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx += 1;
  }
  const rawBin = tokens[idx]?.replace(/^["']|["']$/g, "");
  if (!rawBin) return undefined;
  const bin = path.posix.basename(rawBin);
  if (!/^[a-zA-Z0-9._-]{1,32}$/.test(bin)) return undefined;

  const next = tokens[idx + 1]?.replace(/^["']|["']$/g, "");
  if (next && /^[a-z][a-z0-9_-]{1,24}$/.test(next)) {
    return `${bin} ${next}`;
  }
  return bin;
}

function pruneLruMap(map: Record<string, CountEntry>, maxEntries: number): void {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return;
  keys.sort((a, b) => (map[a].lastUsedAt || "").localeCompare(map[b].lastUsedAt || ""));
  for (const key of keys.slice(0, keys.length - maxEntries)) {
    delete map[key];
  }
}

export function recordUsageEvent(
  store: UsageStore,
  event: UsageEvent,
  nowIso: string = new Date().toISOString(),
): UsageStore {
  store.updatedAt = nowIso;
  if (event.kind === "mcp") {
    const entry = store.mcpServers[event.server] || { calls: 0, lastUsedAt: nowIso, tools: {} };
    entry.calls += 1;
    entry.lastUsedAt = nowIso;
    entry.tools[event.tool] = (entry.tools[event.tool] || 0) + 1;
    store.mcpServers[event.server] = entry;
  } else if (event.kind === "skill") {
    const entry = Object.hasOwn(store.skills, event.name)
      ? store.skills[event.name] : { calls: 0, lastUsedAt: nowIso };
    if (event.invocation_id && entry.invocation_id === event.invocation_id) return store;
    entry.calls += 1;
    entry.lastUsedAt = nowIso;
    if (event.invocation_id) entry.invocation_id = event.invocation_id;
    Object.defineProperty(store.skills, event.name, { value: entry, enumerable: true, configurable: true, writable: true });
  } else if (event.kind === "command") {
    const entry = store.commandPatterns[event.signature] || { calls: 0, lastUsedAt: nowIso };
    entry.calls += 1;
    entry.lastUsedAt = nowIso;
    store.commandPatterns[event.signature] = entry;
    pruneLruMap(store.commandPatterns, MAX_COMMAND_PATTERNS);
  }
  return store;
}

function accumulateModelEntry(
  targetMap: Record<string, ModelUsageEntry>,
  key: string,
  input: ModelUsageInput,
  nowIso: string,
): void {
  const cur = targetMap[key] || {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    lastUsedAt: nowIso,
  };
  cur.turns += Math.max(0, Number(input.turns ?? 1));
  cur.inputTokens += Math.max(0, Number(input.input ?? 0));
  cur.outputTokens += Math.max(0, Number(input.output ?? 0));
  cur.cacheReadTokens += Math.max(0, Number(input.cacheRead ?? 0));
  cur.cacheWriteTokens += Math.max(0, Number(input.cacheWrite ?? 0));
  cur.costUsd += Math.max(0, Number(input.costUsd ?? 0));
  cur.lastUsedAt = nowIso;
  targetMap[key] = cur;
}

export function recordModelUsage(
  store: UsageStore,
  input: ModelUsageInput,
  nowIso: string = new Date().toISOString(),
): UsageStore {
  const provider = (input.provider || "unknown").trim() || "unknown";
  const modelId = (input.modelId || "unknown").trim() || "unknown";
  const key = `${provider}/${modelId}`;
  const day = nowIso.slice(0, 10);
  store.updatedAt = nowIso;
  if (!store.modelUsage) store.modelUsage = {};
  if (!store.dailyModelUsage) store.dailyModelUsage = {};
  accumulateModelEntry(store.modelUsage, key, input, nowIso);
  if (!store.dailyModelUsage[day]) store.dailyModelUsage[day] = {};
  accumulateModelEntry(store.dailyModelUsage[day], key, input, nowIso);
  const days = Object.keys(store.dailyModelUsage).sort();
  if (days.length > MAX_DAILY_MODEL_DAYS) {
    for (const oldDay of days.slice(0, days.length - MAX_DAILY_MODEL_DAYS)) {
      delete store.dailyModelUsage[oldDay];
    }
  }
  return store;
}

function loadUsageStore(filePath: string, profileName: string): UsageStore {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<UsageStore>;
    if (parsed && typeof parsed === "object") {
      return {
        version: 1,
        profile: parsed.profile || profileName,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        mcpServers: parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {},
        skills: parsed.skills && typeof parsed.skills === "object" ? parsed.skills : {},
        commandPatterns:
          parsed.commandPatterns && typeof parsed.commandPatterns === "object" ? parsed.commandPatterns : {},
        modelUsage: parsed.modelUsage && typeof parsed.modelUsage === "object" ? parsed.modelUsage : {},
        dailyModelUsage:
          parsed.dailyModelUsage && typeof parsed.dailyModelUsage === "object" ? parsed.dailyModelUsage : {},
      };
    }
  } catch {
    // Missing or malformed store starts clean (fail-open).
  }
  return createEmptyUsageStore(profileName);
}

function saveUsageStoreAtomic(filePath: string, store: UsageStore): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fail-open on telemetry persistence errors.
  }
}

export function formatUsageAuditReport(params: {
  store: UsageStore;
  installedSkills: readonly string[];
  configuredMcpServers: readonly string[];
  staleDays?: number;
  nowMs?: number;
}): string {
  const staleDays = params.staleDays ?? 30;
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - staleDays * 86_400_000;

  const isStale = (entry: CountEntry | McpServerUsageEntry | undefined): boolean => {
    if (!entry || entry.calls <= 0) return true;
    const ts = Date.parse(entry.lastUsedAt);
    return Number.isFinite(ts) ? ts < cutoffMs : false;
  };

  const hotMcps = Object.entries(params.store.mcpServers)
    .filter(([, v]) => v.calls > 0)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 6)
    .map(([k, v]) => `${k} (${v.calls})`);

  const hotSkills = Object.entries(params.store.skills)
    .filter(([, v]) => v.calls > 0)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 6)
    .map(([k, v]) => `${k} (${v.calls})`);

  const lookupMcpEntry = (name: string): McpServerUsageEntry | undefined =>
    params.store.mcpServers[name] ??
    params.store.mcpServers[name.replace(/-/g, "_")] ??
    params.store.mcpServers[name.replace(/_/g, "-")];

  const staleSkills = params.installedSkills.filter((name) => isStale(params.store.skills[name]));
  const staleMcps = params.configuredMcpServers.filter((name) => isStale(lookupMcpEntry(name)));

  const repeatedCmds = Object.entries(params.store.commandPatterns)
    .filter(([, v]) => v.calls >= 5)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 6)
    .map(([k, v]) => `${k} (${v.calls}x)`);

  const todayKey = new Date(nowMs).toISOString().slice(0, 10);
  const todayModels = Object.entries(params.store.dailyModelUsage?.[todayKey] || {})
    .filter(([, v]) => v.turns > 0)
    .sort((a, b) => b[1].turns - a[1].turns)
    .slice(0, 3)
    .map(([k, v]) => `${k} (${v.turns}t/$${v.costUsd.toFixed(2)})`);

  return [
    `Usage Audit (${params.store.profile}, window=${staleDays}d)`,
    `Hot MCPs: ${hotMcps.length ? hotMcps.join(", ") : "none recorded"}`,
    `Hot Skills: ${hotSkills.length ? hotSkills.join(", ") : "none recorded"}`,
    `Stale Skills (${staleSkills.length}/${params.installedSkills.length}): ${staleSkills.length ? staleSkills.join(", ") : "none"}`,
    `Stale MCPs (${staleMcps.length}/${params.configuredMcpServers.length}): ${staleMcps.length ? staleMcps.join(", ") : "none"}`,
    `Repeat command candidates (>=5x): ${repeatedCmds.length ? repeatedCmds.join(", ") : "none"}`,
    `Today model turns: ${todayModels.length ? todayModels.join(", ") : "none recorded"}`,
  ].join("\n");
}

function collectModelBucket(
  store: UsageStore,
  window: "today" | "7d" | "all",
  nowMs: number,
): Record<string, ModelUsageEntry> {
  if (window === "all") {
    return store.modelUsage || {};
  }
  const merged: Record<string, ModelUsageEntry> = {};
  const todayDay = new Date(nowMs).toISOString().slice(0, 10);
  const minDay = new Date(nowMs - 6 * 86_400_000).toISOString().slice(0, 10);
  for (const [day, bucket] of Object.entries(store.dailyModelUsage || {})) {
    if (window === "today" ? day !== todayDay : day < minDay || day > todayDay) continue;
    for (const [key, entry] of Object.entries(bucket || {})) {
      const [provider = "unknown", ...rest] = key.split("/");
      accumulateModelEntry(
        merged,
        key,
        {
          provider,
          modelId: rest.join("/") || "unknown",
          turns: entry.turns,
          input: entry.inputTokens,
          output: entry.outputTokens,
          cacheRead: entry.cacheReadTokens,
          cacheWrite: entry.cacheWriteTokens,
          costUsd: entry.costUsd,
        },
        entry.lastUsedAt || `${day}T00:00:00Z`,
      );
    }
  }
  return merged;
}

export function formatQuotaUsageReport(params: {
  store: UsageStore;
  window?: "today" | "7d" | "all";
  nowMs?: number;
}): string {
  const win = params.window ?? "today";
  const nowMs = params.nowMs ?? Date.now();
  const bucket = collectModelBucket(params.store, win, nowMs);
  const entries = Object.entries(bucket)
    .filter(([, v]) => v.turns > 0)
    .sort((a, b) => b[1].turns - a[1].turns || b[1].outputTokens - a[1].outputTokens);

  if (entries.length === 0) {
    return `Quota Usage (${params.store.profile}, window=${win}): no assistant turns recorded yet.`;
  }

  const byProvider: Record<string, { turns: number; out: number; cost: number }> = {};
  const lines = entries.map(([key, v]) => {
    const prov = key.split("/")[0] || "unknown";
    const agg = byProvider[prov] || { turns: 0, out: 0, cost: 0 };
    agg.turns += v.turns;
    agg.out += v.outputTokens;
    agg.cost += v.costUsd;
    byProvider[prov] = agg;

    const totalIn = v.inputTokens + v.cacheReadTokens;
    const cachePct = totalIn > 0 ? Math.round((v.cacheReadTokens / totalIn) * 100) : 0;
    const costStr = v.costUsd > 0 ? ` est=$${v.costUsd.toFixed(4)}` : " (subscription/0$)";
    return `- ${key}: turns=${v.turns} in=${v.inputTokens} cacheR=${v.cacheReadTokens} (${cachePct}%) out=${v.outputTokens}${costStr}`;
  });

  const providerSummary = Object.entries(byProvider)
    .sort((a, b) => b[1].turns - a[1].turns)
    .map(([p, s]) => `${p}: ${s.turns}t / ${s.out}out / $${s.cost.toFixed(4)}`)
    .join(" | ");

  return [
    `Quota Usage (${params.store.profile}, window=${win})`,
    `Providers: ${providerSummary}`,
    ...lines,
  ].join("\n");
}

/** Extract invoked skill names from a prompt, counting Pi expanded `<skill>` blocks once and ignoring body examples. */
export function extractSkillMentionsFromPrompt(prompt: string, aliases?: Map<string, string>): string[] {
  if (!prompt) return [];
  const found = new Set<string>();
  const skillBlockRe = /<skill\b([^>]*)>[\s\S]*?<\/skill>/gi;
  let outside = prompt.replace(skillBlockRe, (_whole, attrs: string) => {
    const nameMatch = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs || "");
    const rawName = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
    const locMatch = /\blocation\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs || "");
    const fromLoc = extractSkillNameFromPath(locMatch?.[1] ?? locMatch?.[2] ?? "");
    if (rawName) {
      found.add(rawName);
      if (fromLoc) aliases?.set(fromLoc, rawName);
    } else if (fromLoc) {
      found.add(fromLoc);
    }
    return " ";
  });

  // Also ignore unclosed <skill ...> headers gracefully if truncated
  outside = outside.replace(/<skill\b[^>]*>[\s\S]*$/i, (tail) => {
    const headEnd = tail.indexOf(">");
    const attrs = headEnd >= 0 ? tail.slice(0, headEnd) : "";
    const nameMatch = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const rawName = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
    if (rawName) found.add(rawName);
    return " ";
  });

  const slashRe = /(?:^|\s)\/skill:([a-zA-Z0-9._-]+)/g;
  const pathRe = /skills[\\/](?:[a-zA-Z0-9._-]+[\\/])*([a-zA-Z0-9._-]+)[\\/]SKILL\.md\b/gi;
  let m: RegExpExecArray | null;
  while ((m = slashRe.exec(outside)) !== null) found.add(m[1]);
  while ((m = pathRe.exec(outside)) !== null) found.add(m[1]);
  return [...found];
}

/** Discover active skill names from Pi's live command registry (`source === "skill"`). */
export function discoverLiveSkills(pi: Partial<ExtensionAPI>): string[] {
  const raw = (pi as { getCommands?: () => unknown }).getCommands?.();
  if (!Array.isArray(raw)) return [];
  const names = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const cmd = entry as { name?: unknown; source?: unknown };
    if (cmd.source !== "skill" || typeof cmd.name !== "string") continue;
    const clean = cmd.name.trim().replace(/^skill:/i, "");
    if (clean) names.add(clean);
  }
  return [...names].sort();
}

/** Discover active MCP server names from Pi's live registry and tool list, deduplicating `-`/`_` aliases. */
export function discoverLiveMcpServers(pi: Partial<ExtensionAPI>): string[] {
  const canonicalByNorm = new Map<string, string>();
  const addServer = (rawName: string): void => {
    const clean = rawName.trim();
    if (!clean) return;
    const norm = clean.toLowerCase().replace(/-/g, "_");
    if (!canonicalByNorm.has(norm)) canonicalByNorm.set(norm, clean);
  };

  const rawServers = (pi as { getMcpServers?: () => unknown }).getMcpServers?.();
  const ingestEntry = (name: string, meta: unknown): void => {
    if (meta && typeof meta === "object" && (meta as { enabled?: unknown }).enabled === false) return;
    addServer(name);
  };
  if (Array.isArray(rawServers)) {
    for (const item of rawServers) {
      if (typeof item === "string") ingestEntry(item, undefined);
      else if (item && typeof item === "object") {
        const entry = item as { name?: unknown; id?: unknown };
        const name = typeof entry.name === "string" ? entry.name : typeof entry.id === "string" ? entry.id : "";
        ingestEntry(name, item);
      }
    }
  } else if (rawServers instanceof Map) {
    for (const [k, v] of rawServers.entries()) ingestEntry(String(k), v);
  } else if (rawServers && typeof rawServers === "object") {
    for (const [k, v] of Object.entries(rawServers as Record<string, unknown>)) ingestEntry(k, v);
  }

  const rawTools = (pi as { getAllTools?: () => unknown }).getAllTools?.();
  if (Array.isArray(rawTools)) {
    for (const tool of rawTools) {
      const name =
        typeof tool === "string"
          ? tool
          : tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string"
            ? (tool as { name: string }).name
            : "";
      const ref = extractMcpToolRef(name);
      if (ref) addServer(ref.server);
    }
  }

  return [...canonicalByNorm.values()].sort();
}

function readInstalledNames(config: PiaductProfileConfig): {
  installedSkills: string[];
  configuredMcpServers: string[];
} {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.join(os.homedir(), ".pi", "profiles", config.profileName);

  const installedSkills: string[] = [];
  try {
    const entries = fs.readdirSync(path.join(agentDir, "skills"), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        installedSkills.push(entry.name);
      }
    }
    installedSkills.sort();
  } catch {
    // ignore missing skills dir
  }

  const configuredMcpServers: string[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, "mcp.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
      configuredMcpServers.push(...Object.keys(parsed.mcpServers).sort());
    }
  } catch {
    // ignore missing mcp.json
  }

  return { installedSkills, configuredMcpServers };
}

/** Zero-prompt-overhead tracker for MCP servers, skills, model quota/tokens, and repeated bash signatures. */
export function registerPiaductUsageTracker(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
): UsageTrackerHandle {
  if (process.env.PIADUCT_SUBAGENT === "1") {
    return { recordModelUsage: () => {} };
  }

  const usagePath = resolveUsageFilePath(config.profileName);
  const store = loadUsageStore(usagePath, config.profileName);
  const collectCommandSignatures = config.launcher?.collectCommandSignatures !== false;
  const pendingBash = new Map<string, string>();
  let dirty = false;
  const invocations = new Map<string, string>();
  const aliases = new Map<string, string>();

  const record = (ev: UsageEvent) => {
    recordUsageEvent(store, ev);
    dirty = true;
  };

  const trackModelUsage = (entry: ModelUsageInput, nowIso?: string) => {
    recordModelUsage(store, entry, nowIso);
    dirty = true;
  };

  const trackSkill = (name: string) => {
    name = aliases.get(name) ?? name;
    if (invocations.has(name)) return;
    const invocation_id = randomUUID();
    invocations.set(name, invocation_id);
    record({ kind: "skill", name, invocation_id });
  };

  pi.on("message_start", async ({ message }) => {
    if (message.role !== "user") return;
    invocations.clear();
    aliases.clear();
    const prompt = typeof message.content === "string" ? message.content : message.content
      .map((block) => block.type === "text" ? block.text : "").join("\n");
    for (const name of extractSkillMentionsFromPrompt(prompt, aliases)) trackSkill(name);
  });

  pi.on("tool_call", async (event: ToolCallEvent) => {
    const input = (event.input || {}) as Record<string, unknown>;
    const mcpRef = extractMcpToolRef(event.toolName);
    if (mcpRef) {
      record({ kind: "mcp", server: mcpRef.server, tool: mcpRef.tool });
      return;
    }

    if (event.toolName === "read") {
      const target =
        typeof input.path === "string"
          ? input.path
          : typeof input.file_path === "string"
            ? input.file_path
            : "";
      const skill = extractSkillNameFromPath(target);
      if (skill) trackSkill(skill);
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (!cmd) return;
      if (collectCommandSignatures && event.toolCallId) pendingBash.set(event.toolCallId, cmd);
      const skillRe = /[^\s"'`]*skills[\\/](?:[a-zA-Z0-9._-]+[\\/])*([a-zA-Z0-9._-]+)[\\/]SKILL\.md\b/gi;
      let m: RegExpExecArray | null;
      while ((m = skillRe.exec(cmd)) !== null) trackSkill(m[1]);
    }
  });

  pi.on("tool_result", async (event: ToolResultEvent & { isError?: boolean; input?: Record<string, unknown> }) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const cmd =
      pendingBash.get(event.toolCallId) ||
      (typeof event.input?.command === "string" ? event.input.command : "");
    if (event.toolCallId) pendingBash.delete(event.toolCallId);
    if (!collectCommandSignatures || event.isError || !cmd) return;
    const sig = extractCommandSignature(cmd);
    if (sig) record({ kind: "command", signature: sig });
  });

  pi.on("message_end", async (event: any) => {
    const msg = event?.message;
    if (msg?.role !== "assistant" || !msg?.usage) return;
    const u = msg.usage;
    const costVal = typeof u.cost?.total === "number" ? u.cost.total : typeof u.cost === "number" ? u.cost : 0;
    trackModelUsage({
      provider: String(msg.provider || "unknown"),
      modelId: String(msg.model || "unknown"),
      turns: 1,
      input: Number(u.input || u.inputTokens || 0),
      output: Number(u.output || u.outputTokens || 0),
      cacheRead: Number(u.cacheRead || u.cacheReadTokens || 0),
      cacheWrite: Number(u.cacheWrite || u.cacheWriteTokens || 0),
      costUsd: Number(costVal || 0),
    });
  });

  pi.on("agent_end" as any, async () => {
    pendingBash.clear();
    invocations.clear();
    aliases.clear();
    if (!dirty) return;
    saveUsageStoreAtomic(usagePath, store);
    dirty = false;
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("usage-audit", {
      description: "Inspect hot/stale MCPs, skills, and repeat CLI command candidates (read-only).",
      handler: async (args, ctx) => {
        const parsedDays = Number.parseInt(String(args || "").trim(), 10);
        const staleDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 30;
        const fallback = readInstalledNames(config);
        const managed = config.launcher?.managed === true;
        const installedSkills =
          managed && typeof (pi as { getCommands?: unknown }).getCommands === "function"
            ? discoverLiveSkills(pi)
            : fallback.installedSkills;
        const configuredMcpServers =
          managed &&
          (typeof (pi as { getMcpServers?: unknown }).getMcpServers === "function" ||
            typeof (pi as { getAllTools?: unknown }).getAllTools === "function")
            ? discoverLiveMcpServers(pi)
            : fallback.configuredMcpServers;
        const report = formatUsageAuditReport({
          store,
          installedSkills,
          configuredMcpServers,
          staleDays,
        });
        ctx.ui?.notify?.(report, "info");
      },
    });

    pi.registerCommand("quota-usage", {
      description: "Inspect token, cache-hit, and cost breakdown by provider/model: /quota-usage [today|7d|all]",
      handler: async (args, ctx) => {
        const raw = String(args || "").trim().toLowerCase();
        const win = raw === "7d" || raw === "all" || raw === "today" ? raw : "today";
        const report = formatQuotaUsageReport({ store, window: win });
        ctx.ui?.notify?.(report, "info");
      },
    });
  }

  return { recordModelUsage: trackModelUsage };
}
