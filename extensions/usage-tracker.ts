// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";

export interface McpServerUsageEntry {
  calls: number;
  lastUsedAt: string;
  tools: Record<string, number>;
}

export interface CountEntry {
  calls: number;
  lastUsedAt: string;
}

export interface UsageStore {
  version: 1;
  profile: string;
  updatedAt: string;
  mcpServers: Record<string, McpServerUsageEntry>;
  skills: Record<string, CountEntry>;
  commandPatterns: Record<string, CountEntry>;
}

export type UsageEvent =
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "skill"; name: string }
  | { kind: "command"; signature: string };

const MAX_COMMAND_PATTERNS = 100;

export function createEmptyUsageStore(profileName: string, nowIso = new Date().toISOString()): UsageStore {
  return {
    version: 1,
    profile: profileName,
    updatedAt: nowIso,
    mcpServers: {},
    skills: {},
    commandPatterns: {},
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

/** Extract skill directory name from `.../skills/<name>/SKILL.md` paths. */
export function extractSkillNameFromPath(filePath: string): string | undefined {
  if (!filePath) return undefined;
  const norm = filePath.replace(/\\/g, "/").trim();
  const match = /(?:^|\/)skills\/([a-zA-Z0-9._-]+)\/SKILL\.md$/i.exec(norm);
  return match?.[1];
}

/** Parse `mcp__<server>__<tool>` names exposed by Pi MCP integration. */
export function extractMcpToolRef(toolName: string): { server: string; tool: string } | undefined {
  if (!toolName) return undefined;
  const match = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/.exec(toolName.trim());
  if (!match) return undefined;
  return { server: match[1], tool: match[2] };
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
    const entry = store.skills[event.name] || { calls: 0, lastUsedAt: nowIso };
    entry.calls += 1;
    entry.lastUsedAt = nowIso;
    store.skills[event.name] = entry;
  } else if (event.kind === "command") {
    const entry = store.commandPatterns[event.signature] || { calls: 0, lastUsedAt: nowIso };
    entry.calls += 1;
    entry.lastUsedAt = nowIso;
    store.commandPatterns[event.signature] = entry;
    pruneLruMap(store.commandPatterns, MAX_COMMAND_PATTERNS);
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

  const staleSkills = params.installedSkills.filter((name) => isStale(params.store.skills[name]));
  const staleMcps = params.configuredMcpServers.filter((name) => isStale(params.store.mcpServers[name]));

  const repeatedCmds = Object.entries(params.store.commandPatterns)
    .filter(([, v]) => v.calls >= 5)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 6)
    .map(([k, v]) => `${k} (${v.calls}x)`);

  return [
    `Usage Audit (${params.store.profile}, window=${staleDays}d)`,
    `Hot MCPs: ${hotMcps.length ? hotMcps.join(", ") : "none recorded"}`,
    `Hot Skills: ${hotSkills.length ? hotSkills.join(", ") : "none recorded"}`,
    `Stale Skills (${staleSkills.length}/${params.installedSkills.length}): ${staleSkills.length ? staleSkills.join(", ") : "none"}`,
    `Stale MCPs (${staleMcps.length}/${params.configuredMcpServers.length}): ${staleMcps.length ? staleMcps.join(", ") : "none"}`,
    `Repeat command candidates (>=5x): ${repeatedCmds.length ? repeatedCmds.join(", ") : "none"}`,
  ].join("\n");
}

function extractSkillMentionsFromPrompt(prompt: string): string[] {
  if (!prompt) return [];
  const found = new Set<string>();
  const slashRe = /(?:^|\s)\/skill:([a-zA-Z0-9._-]+)/g;
  const pathRe = /skills\/([a-zA-Z0-9._-]+)\/SKILL\.md\b/gi;
  let m: RegExpExecArray | null;
  while ((m = slashRe.exec(prompt)) !== null) found.add(m[1]);
  while ((m = pathRe.exec(prompt)) !== null) found.add(m[1]);
  return [...found];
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

/** Zero-prompt-overhead tracker for MCP servers, skills, and repeated bash signatures + `/usage-audit`. */
export function registerPiaductUsageTracker(pi: ExtensionAPI, config: PiaductProfileConfig): void {
  if (process.env.PIADUCT_SUBAGENT === "1") return;

  const usagePath = resolveUsageFilePath(config.profileName);
  const store = loadUsageStore(usagePath, config.profileName);
  const pendingBash = new Map<string, string>();
  let dirty = false;

  const record = (ev: UsageEvent) => {
    recordUsageEvent(store, ev);
    dirty = true;
  };

  pi.on("before_agent_start", async (event: any) => {
    const prompt = typeof event?.prompt === "string" ? event.prompt : "";
    for (const name of extractSkillMentionsFromPrompt(prompt)) {
      record({ kind: "skill", name });
    }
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
      if (skill) record({ kind: "skill", name: skill });
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (!cmd) return;
      if (event.toolCallId) pendingBash.set(event.toolCallId, cmd);
      const skillRe = /[^\s"'`]*skills\/([a-zA-Z0-9._-]+)\/SKILL\.md\b/gi;
      let m: RegExpExecArray | null;
      while ((m = skillRe.exec(cmd)) !== null) {
        record({ kind: "skill", name: m[1] });
      }
    }
  });

  pi.on("tool_result", async (event: ToolResultEvent & { isError?: boolean; input?: Record<string, unknown> }) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const cmd =
      pendingBash.get(event.toolCallId) ||
      (typeof event.input?.command === "string" ? event.input.command : "");
    if (event.toolCallId) pendingBash.delete(event.toolCallId);
    if (event.isError || !cmd) return;
    const sig = extractCommandSignature(cmd);
    if (sig) record({ kind: "command", signature: sig });
  });

  pi.on("agent_end" as any, async () => {
    pendingBash.clear();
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
        const { installedSkills, configuredMcpServers } = readInstalledNames(config);
        const report = formatUsageAuditReport({
          store,
          installedSkills,
          configuredMcpServers,
          staleDays,
        });
        ctx.ui?.notify?.(report, "info");
      },
    });
  }
}
