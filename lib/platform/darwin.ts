// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import os from "node:os";
import {
  collectGenericOsMemorySnapshot,
  computeAgentTreeRss,
  GIB,
  MIB,
  type OsMemorySnapshot,
  type OsPressureLevel,
  type PlatformAdapter,
} from "./types.ts";

function parseUnitToBytes(val: string, unit: string): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const u = unit.toUpperCase();
  if (u.startsWith("G")) return Math.round(n * GIB);
  if (u.startsWith("M")) return Math.round(n * MIB);
  if (u.startsWith("K")) return Math.round(n * 1024);
  return Math.round(n);
}

/** Pure parser for macOS `sysctl kern.memorystatus_vm_pressure_level hw.memsize vm.swapusage kern.memorystatus_level` + `vm_stat`. */
export function parseDarwinMemoryStats(params: {
  pressureRaw: string;
  memsizeRaw: string;
  swapusageRaw: string;
  vmStatRaw: string;
  memorystatusLevelRaw?: string;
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

  const levelRaw = params.memorystatusLevelRaw?.trim();
  const parsedLevel = levelRaw ? Number(levelRaw) : Number.NaN;
  const hasKernelLevel =
    Number.isFinite(parsedLevel) && parsedLevel >= 0 && parsedLevel <= 100;

  const fallbackAvailableBytes = Math.min(
    totalBytes,
    (freePages + inactivePages + specPages + purgePages) * pageSize,
  );
  const availablePercent = hasKernelLevel
    ? Math.round(parsedLevel)
    : Math.round((fallbackAvailableBytes / totalBytes) * 100);
  const availableBytes = hasKernelLevel
    ? Math.round((availablePercent / 100) * totalBytes)
    : fallbackAvailableBytes;
  const compressedBytes = compPages * pageSize;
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

function collectDarwinMemorySnapshot(): OsMemorySnapshot {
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
    let memorystatusLevelRaw: string | undefined;
    try {
      memorystatusLevelRaw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], {
        encoding: "utf8",
        timeout: 1500,
      });
    } catch {
      memorystatusLevelRaw = undefined;
    }
    const vmStatRaw = execFileSync("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: 1500 });
    const psRaw = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,comm="], {
      encoding: "utf8",
      timeout: 2000,
    });
    return parseDarwinMemoryStats({
      pressureRaw,
      memsizeRaw,
      swapusageRaw,
      vmStatRaw,
      memorystatusLevelRaw,
      psRaw,
    });
  } catch {
    return collectGenericOsMemorySnapshot("darwin");
  }
}

export const darwinPlatformAdapter: PlatformAdapter = {
  id: "darwin",
  collectMemorySnapshot: collectDarwinMemorySnapshot,
  scratchpadGlobs: () => ["/private/tmp/claude-{uid}/*/{session_id}", "/tmp/claude-{uid}/*/{session_id}"],
  guardRules: () => [
    {
      id: "launchctl",
      command: ["launchctl"],
      sub_not: [
        "list",
        "print",
        "print-disabled",
        "print-cache",
        "blame",
        "version",
        "help",
        "procinfo",
        "hostinfo",
        "managername",
        "managerpid",
        "manageruid",
        "getenv",
        "error",
        "examine",
        "dumpstate",
        "dumpjpcategory",
        "resolveport",
      ],
      why: "modifies macOS launchd services",
    },
    {
      id: "keychain-secrets",
      command: ["security"],
      sub: [
        "find-generic-password",
        "find-internet-password",
        "dump-keychain",
        "delete-generic-password",
        "delete-internet-password",
        "export",
        "import",
      ],
      why: "reads or modifies macOS Keychain credentials",
    },
    {
      id: "osascript",
      command: ["osascript"],
      why: "executes macOS AppleScript/JXA automation",
    },
    {
      id: "disk-erase",
      command: ["diskutil"],
      sub: ["eraseDisk", "eraseVolume", "partitionDisk", "zeroDisk", "randomDisk", "secureErase"],
      why: "erases or repartitions disk volumes",
    },
    {
      id: "disk-apfs-delete",
      command: ["diskutil"],
      sub: ["apfs"],
      sub2: ["deleteVolume", "deleteContainer"],
      why: "deletes APFS container or volume",
    },
    {
      id: "mkfs",
      command: ["newfs_apfs", "newfs_hfs", "newfs_exfat"],
      why: "formats a filesystem",
    },
  ],
};

export default darwinPlatformAdapter;
