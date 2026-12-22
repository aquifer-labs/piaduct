// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import path from "node:path";
import type { BashGuardRule } from "../shell-guard.ts";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

export type PlatformId = "darwin" | "linux" | "win32";
export type OsPressureLevel = 1 | 2 | 4; // 1=normal, 2=warn, 4=critical

export interface OsMemorySnapshot {
  platform: string;
  totalBytes: number;
  availableBytes: number;
  availablePercent: number;
  pressureLevel: OsPressureLevel;
  swapUsedBytes: number;
  swapTotalBytes: number;
  compressedBytes: number;
  swapouts: number;
  pageouts: number;
  agentRssBytes: number;
  agentCount: number;
  swapSupported?: boolean;
  compressedSupported?: boolean;
  agentRssScope?: "tree" | "process" | "unavailable";
}

export interface PlatformAdapter {
  readonly id: PlatformId;
  collectMemorySnapshot(): OsMemorySnapshot;
  guardRules(): BashGuardRule[];
  scratchpadGlobs(): string[];
}

const AGENT_ROOT_MARKERS = [
  "/Orca.app/",
  "/Antigravity.app/",
  "/ChatGPT.app/",
  "/Claude.app/",
  "/codex-cli/",
  "/claude-code/",
];
const AGENT_BIN_NAMES = new Set([
  "codex",
  "claude",
  "pi",
  "agent-worker-router",
  "artesian-mcp",
  "artesian",
]);

/** Sum RSS bytes across agent host apps, CLIs, workers, and their descendant trees from `ps` output. */
export function computeAgentTreeRss(psText: string): { rssBytes: number; count: number } {
  const rows: Array<{ pid: number; ppid: number; rssKib: number; comm: string }> = [];
  const children = new Map<number, number[]>();

  for (const line of psText.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const rssKib = Number(m[3]);
    const comm = m[4].trim();
    rows.push({ pid, ppid, rssKib, comm });
    const arr = children.get(ppid) || [];
    arr.push(pid);
    children.set(ppid, arr);
  }

  const roots = new Set<number>();
  for (const r of rows) {
    const baseName = path.posix.basename(r.comm.replace(/\\/g, "/"));
    if (AGENT_ROOT_MARKERS.some((m) => r.comm.includes(m)) || AGENT_BIN_NAMES.has(baseName)) {
      roots.add(r.pid);
    }
  }

  const tree = new Set<number>(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const child of children.get(cur) || []) {
      if (!tree.has(child)) {
        tree.add(child);
        queue.push(child);
      }
    }
  }

  let rssKibSum = 0;
  for (const r of rows) {
    if (tree.has(r.pid)) rssKibSum += r.rssKib;
  }
  return { rssBytes: rssKibSum * 1024, count: tree.size };
}

/** Fallback cross-platform OS memory snapshot using standard Node `os` APIs. */
export function collectGenericOsMemorySnapshot(
  platform: string = process.platform,
  opts?: { processRssBytes?: number },
): OsMemorySnapshot {
  const totalBytes = Math.max(os.totalmem(), 1);
  const availableBytes = os.freemem();
  const availablePercent = Math.round((availableBytes / totalBytes) * 100);
  const pressureLevel: OsPressureLevel = availablePercent < 12 ? 4 : availablePercent < 25 ? 2 : 1;
  const rawRss =
    opts?.processRssBytes !== undefined
      ? opts.processRssBytes
      : typeof process.memoryUsage?.rss === "function"
        ? process.memoryUsage.rss()
        : process.memoryUsage().rss;
  const rssBytes = Number.isFinite(rawRss) && rawRss > 0 ? Math.round(rawRss) : 0;
  return {
    platform,
    totalBytes,
    availableBytes,
    availablePercent,
    pressureLevel,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    compressedBytes: 0,
    swapouts: 0,
    pageouts: 0,
    agentRssBytes: rssBytes,
    agentCount: rssBytes > 0 ? 1 : 0,
    swapSupported: false,
    compressedSupported: false,
    agentRssScope: rssBytes > 0 ? "process" : "unavailable",
  };
}
