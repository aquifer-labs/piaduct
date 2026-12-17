// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import {
  collectGenericOsMemorySnapshot,
  computeAgentTreeRss,
  type OsMemorySnapshot,
  type OsPressureLevel,
  type PlatformAdapter,
} from "./types.ts";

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

function collectLinuxMemorySnapshot(): OsMemorySnapshot {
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
    return collectGenericOsMemorySnapshot("linux");
  }
}

export const linuxPlatformAdapter: PlatformAdapter = {
  id: "linux",
  collectMemorySnapshot: collectLinuxMemorySnapshot,
  scratchpadGlobs: () => ["/tmp/claude-{uid}/*/{session_id}"],
  guardRules: () => [
    {
      id: "mkfs",
      command: ["mkfs", "mkfs.ext4", "mkfs.xfs", "mkfs.btrfs"],
      why: "formats a filesystem",
    },
    {
      id: "systemctl-change",
      command: ["systemctl"],
      sub_not: ["status", "show", "list-units", "list-unit-files", "is-active", "is-enabled", "cat"],
      why: "modifies systemd services",
    },
  ],
};

export default linuxPlatformAdapter;
