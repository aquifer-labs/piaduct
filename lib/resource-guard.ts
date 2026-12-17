// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTranslator, resolveLocale } from "./i18n.ts";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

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
}

export interface ResourceAdmissionDecision {
  safe: boolean;
  reason?: string;
  swapMode: string;
  snapshot: OsMemorySnapshot;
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

function parseUnitToBytes(val: string, unit: string): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const u = unit.toUpperCase();
  if (u.startsWith("G")) return Math.round(n * GIB);
  if (u.startsWith("M")) return Math.round(n * MIB);
  if (u.startsWith("K")) return Math.round(n * 1024);
  return Math.round(n);
}

/** Pure parser for macOS `sysctl kern.memorystatus_vm_pressure_level hw.memsize vm.swapusage` + `vm_stat`. */
export function parseDarwinMemoryStats(params: {
  pressureRaw: string;
  memsizeRaw: string;
  swapusageRaw: string;
  vmStatRaw: string;
  psRaw?: string;
}): OsMemorySnapshot {
  const pNum = Number(params.pressureRaw.trim());
  const pressureLevel: OsPressureLevel = pNum >= 4 ? 4 : pNum >= 2 ? 2 : 1;
  const totalBytes = Math.max(Number(params.memsizeRaw.trim()) || os.totalmem(), 1);

  const usedMatch = /used\s*=\s*([\d.]+)\s*([KMG])/i.exec(params.swapusageRaw);
  const totalSwapMatch = /total\s*=\s*([\d.]+)\s*([KMG])/i.exec(params.swapusageRaw);
  const swapUsedBytes = usedMatch ? parseUnitToBytes(usedMatch[1], usedMatch[2]) : 0;
  const swapTotalBytes = totalSwapMatch ? parseUnitToBytes(totalSwapMatch[1], totalSwapMatch[2]) : 0;

  const pageMatch = /page size of (\d+) bytes/i.exec(params.vmStatRaw);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  const readPages = (label: string): number => {
    const m = new RegExp(`(?:^|\\n)\\s*"?${label}"?:\\s+(\\d+)\\.?`, "i").exec(params.vmStatRaw);
    return m ? Number(m[1]) : 0;
  };

  // Reclaimable RAM on Apple Silicon XNU = free + inactive + speculative + purgeable.
  const freePages = readPages("Pages free");
  const inactivePages = readPages("Pages inactive");
  const specPages = readPages("Pages speculative");
  const purgePages = readPages("Pages purgeable");
  const compPages = readPages("Pages occupied by compressor");
  const swapouts = readPages("Swapouts");
  const pageouts = readPages("Pageouts");

  const availableBytes = Math.min(
    totalBytes,
    (freePages + inactivePages + specPages + purgePages) * pageSize,
  );
  const compressedBytes = compPages * pageSize;
  const availablePercent = Math.round((availableBytes / totalBytes) * 100);
  const psRes = params.psRaw ? computeAgentTreeRss(params.psRaw) : { rssBytes: 0, count: 0 };

  return {
    platform: "darwin",
    totalBytes,
    availableBytes,
    availablePercent,
    pressureLevel,
    swapUsedBytes,
    swapTotalBytes,
    compressedBytes,
    swapouts,
    pageouts,
    agentRssBytes: psRes.rssBytes,
    agentCount: psRes.count,
  };
}

/** Pure parser for Linux `/proc/meminfo`, optional `/proc/pressure/memory`, and `/proc/vmstat`. */
export function parseLinuxMemoryStats(params: {
  meminfoRaw: string;
  psiRaw?: string;
  vmstatRaw?: string;
  psRaw?: string;
}): OsMemorySnapshot {
  const readKb = (key: string): number => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "im").exec(params.meminfoRaw);
    return m ? Number(m[1]) * 1024 : 0;
  };
  const totalBytes = Math.max(readKb("MemTotal") || os.totalmem(), 1);
  const availableBytes = readKb("MemAvailable") || readKb("MemFree");
  const swapTotalBytes = readKb("SwapTotal");
  const swapFreeBytes = readKb("SwapFree");
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);

  let pressureLevel: OsPressureLevel = 1;
  if (params.psiRaw) {
    const full10 = /^full\s+avg10=([\d.]+)/m.exec(params.psiRaw);
    const some10 = /^some\s+avg10=([\d.]+)/m.exec(params.psiRaw);
    const fullVal = full10 ? Number(full10[1]) : 0;
    const someVal = some10 ? Number(some10[1]) : 0;
    if (fullVal >= 5 || someVal >= 25) pressureLevel = 4;
    else if (fullVal >= 1 || someVal >= 10) pressureLevel = 2;
  }
  const availablePercent = Math.round((availableBytes / totalBytes) * 100);
  if (pressureLevel === 1 && availablePercent < 15) pressureLevel = 4;
  else if (pressureLevel === 1 && availablePercent < 25) pressureLevel = 2;

  const pswpMatch = params.vmstatRaw ? /^pswpout\s+(\d+)/m.exec(params.vmstatRaw) : null;
  const pgpMatch = params.vmstatRaw ? /^pgpgout\s+(\d+)/m.exec(params.vmstatRaw) : null;
  const psRes = params.psRaw ? computeAgentTreeRss(params.psRaw) : { rssBytes: 0, count: 0 };

  return {
    platform: "linux",
    totalBytes,
    availableBytes,
    availablePercent,
    pressureLevel,
    swapUsedBytes,
    swapTotalBytes,
    compressedBytes: readKb("Zswap"),
    swapouts: pswpMatch ? Number(pswpMatch[1]) : 0,
    pageouts: pgpMatch ? Number(pgpMatch[1]) : 0,
    agentRssBytes: psRes.rssBytes,
    agentCount: psRes.count,
  };
}

/** Collect OS-native memory & swap snapshot directly without slow wrappers. */
export function collectOsMemorySnapshot(platform: NodeJS.Platform = process.platform): OsMemorySnapshot {
  if (platform === "darwin") {
    try {
      const pressureRaw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const memsizeRaw = execFileSync("/usr/sbin/sysctl", ["-n", "hw.memsize"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const swapusageRaw = execFileSync("/usr/sbin/sysctl", ["-n", "vm.swapusage"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const vmStatRaw = execFileSync("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: 1500 });
      const psRaw = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,comm="], {
        encoding: "utf8",
        timeout: 2000,
      });
      return parseDarwinMemoryStats({ pressureRaw, memsizeRaw, swapusageRaw, vmStatRaw, psRaw });
    } catch {
      // fall through to generic Node os metrics
    }
  } else if (platform === "linux") {
    try {
      const meminfoRaw = fs.readFileSync("/proc/meminfo", "utf8");
      const psiRaw = fs.existsSync("/proc/pressure/memory")
        ? fs.readFileSync("/proc/pressure/memory", "utf8")
        : "";
      const vmstatRaw = fs.existsSync("/proc/vmstat") ? fs.readFileSync("/proc/vmstat", "utf8") : "";
      const psRaw = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,comm="], {
        encoding: "utf8",
        timeout: 2000,
      });
      return parseLinuxMemoryStats({ meminfoRaw, psiRaw, vmstatRaw, psRaw });
    } catch {
      // fall through to generic Node os metrics
    }
  }

  const totalBytes = Math.max(os.totalmem(), 1);
  const availableBytes = os.freemem();
  const availablePercent = Math.round((availableBytes / totalBytes) * 100);
  const pressureLevel: OsPressureLevel = availablePercent < 12 ? 4 : availablePercent < 25 ? 2 : 1;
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
    agentRssBytes: 0,
    agentCount: 0,
  };
}

/**
 * Evaluate OS-native resource admission using VM pressure + agent RSS + active swap-out delta.
 * Static idle swap alone never blocks when OS pressure is normal (`1`) and `swapoutsDelta === 0`.
 */
export function evaluateResourceAdmission(params: {
  snapshot: OsMemorySnapshot;
  swapoutsDelta?: number;
  maxAgentRssBytes?: number;
  minAvailablePercent?: number;
}): ResourceAdmissionDecision {
  const {
    snapshot,
    swapoutsDelta = 0,
    maxAgentRssBytes = 12 * GIB,
    minAvailablePercent = snapshot.platform === "darwin" ? 15 : 25,
  } = params;

  let swapMode = "below_1g";
  if (snapshot.swapUsedBytes > 16 * GIB) swapMode = "above_16g";
  else if (snapshot.swapUsedBytes > 2 * GIB) swapMode = "idle_2g_16g";
  else if (snapshot.swapUsedBytes > GIB) swapMode = "idle_1g_2g";

  if (snapshot.pressureLevel >= 2) {
    return { safe: false, reason: "pressure", swapMode, snapshot };
  }
  if (snapshot.availablePercent < minAvailablePercent) {
    return { safe: false, reason: "low_free", swapMode, snapshot };
  }
  if (snapshot.agentRssBytes >= maxAgentRssBytes) {
    return { safe: false, reason: "agent_rss", swapMode, snapshot };
  }
  if (swapoutsDelta > 0) {
    return { safe: false, reason: "active_swapouts", swapMode, snapshot };
  }

  return { safe: true, swapMode, snapshot };
}

/** Format a localized human-readable OS memory & resource status summary. */
export function formatResourceReport(
  decision: ResourceAdmissionDecision,
  locale?: string,
  localeDir?: string,
): string {
  const t = createTranslator(resolveLocale(locale), localeDir);
  const s = decision.snapshot;
  const gib = (b: number) => (b / GIB).toFixed(2);
  const pLabel =
    s.pressureLevel >= 4
      ? t("resources.pressure_critical")
      : s.pressureLevel >= 2
        ? t("resources.pressure_warn")
        : t("resources.pressure_normal");
  const admitLabel = decision.safe
    ? t("resources.admit_ok")
    : t("resources.admit_block", {
        reason: t(`resources.reason.${decision.reason || "pressure"}`),
      });

  return [
    `${t("resources.title", { platform: s.platform })}: ${admitLabel}`,
    `RAM: ${s.availablePercent}% available (${gib(s.availableBytes)} / ${gib(s.totalBytes)} GiB) | VM pressure: ${pLabel} (level=${s.pressureLevel})`,
    `Swap: ${gib(s.swapUsedBytes)} / ${gib(s.swapTotalBytes)} GiB | Compressor: ${gib(s.compressedBytes)} GiB | Agent tree RSS: ${gib(s.agentRssBytes)} GiB (${s.agentCount} procs)`,
  ].join("\n");
}
