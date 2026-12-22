// SPDX-License-Identifier: Apache-2.0

import {
  collectOsMemorySnapshot,
  evaluateResourceAdmission,
  formatResourceReport,
  GIB,
  MIB,
  type OsMemorySnapshot,
  type ResourceAdmissionMode,
} from "./resource-guard.ts";

export interface ResourceCliArgs {
  check: boolean;
  mode: ResourceAdmissionMode;
  json: boolean;
  noWait: boolean;
  maxRssGib: number;
  minFree?: number;
  locale?: string;
}

export function parseResourceCliArgs(argv: string[]): ResourceCliArgs {
  let check = false;
  let mode: ResourceAdmissionMode = "heavy";
  let json = false;
  let noWait = false;
  let maxRssGib = 12;
  let minFree: number | undefined;
  let locale: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--worker") {
      mode = "worker";
    } else if (arg === "--mode" && argv[i + 1]) {
      const val = argv[++i].trim().toLowerCase();
      if (val === "heavy" || val === "worker") mode = val;
      else throw new Error(`Invalid --mode "${val}" (expected heavy|worker)`);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-wait") {
      noWait = true;
    } else if (arg === "--max-rss-gib" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid --max-rss-gib value`);
      maxRssGib = n;
    } else if (arg === "--min-free" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`Invalid --min-free value`);
      minFree = n;
    } else if (arg === "--locale" && argv[i + 1]) {
      locale = argv[++i];
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: piaduct resources [--check] [--mode heavy|worker] [--json] [--max-rss-gib N] [--min-free N] [--no-wait] [--locale en|ru]",
      );
      process.exit(0);
    }
  }
  return { check, mode, json, noWait, maxRssGib, minFree, locale };
}

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

export interface ResourceCheckResult {
  safe: boolean;
  mode: ResourceAdmissionMode;
  platform: string;
  free_percent: number;
  available_percent: number;
  pressure_level: number;
  agent_rss_bytes: number;
  owned_rss_bytes: number;
  compressed_bytes: number;
  swap_bytes: number;
  swap_gib: number;
  swap_mode: string;
  swapouts_delta: number;
  swap_supported?: boolean;
  compressed_supported?: boolean;
  agent_rss_scope?: "tree" | "process" | "unavailable";
  reason?: string;
}

export function runResourceCheck(
  args: ResourceCliArgs,
  deps?: {
    sample?: () => OsMemorySnapshot;
    sleep?: (ms: number) => void;
  },
): { result: ResourceCheckResult; text: string } {
  const sample = deps?.sample ?? collectOsMemorySnapshot;
  const sleep = deps?.sleep ?? sleepSync;
  const maxAgentRssBytes = Math.round(args.maxRssGib * GIB);

  const initial = sample();
  let decision = evaluateResourceAdmission({
    snapshot: initial,
    mode: args.mode,
    swapoutsDelta: 0,
    maxAgentRssBytes,
    minAvailablePercent: args.minFree,
  });
  let finalSnap = initial;
  let swapoutsDelta = 0;
  let swapMode = decision.swapMode;
  let safe = decision.safe;
  let reason = decision.reason;

  if (
    safe &&
    args.check &&
    args.mode === "heavy" &&
    !args.noWait &&
    (initial.pressureLevel >= 2 || initial.swapUsedBytes > GIB)
  ) {
    let checks = 1;
    let stepMs = 2000;
    swapMode = "stable_2s";
    if (initial.swapUsedBytes > 16 * GIB) {
      checks = 2;
      stepMs = 5000;
      swapMode = "stable_10s";
    } else if (initial.swapUsedBytes > 2 * GIB) {
      checks = 2;
      stepMs = 2000;
      swapMode = "stable_4s";
    }

    for (let i = 0; i < checks; i++) {
      sleep(stepMs);
      const cur = sample();
      finalSnap = cur;
      swapoutsDelta = Math.max(0, cur.swapouts - initial.swapouts);
      const swapGrowth = cur.swapUsedBytes - initial.swapUsedBytes;
      decision = evaluateResourceAdmission({
        snapshot: cur,
        mode: args.mode,
        swapoutsDelta,
        maxAgentRssBytes,
        minAvailablePercent: args.minFree,
      });
      if (!decision.safe) {
        safe = false;
        reason = decision.reason;
        break;
      }
      if (swapGrowth > 64 * MIB) {
        safe = false;
        reason = "active_swapouts";
        break;
      }
    }
  }

  const result: ResourceCheckResult = {
    safe,
    mode: args.mode,
    platform: finalSnap.platform,
    free_percent: finalSnap.availablePercent,
    available_percent: finalSnap.availablePercent,
    pressure_level: finalSnap.pressureLevel,
    agent_rss_bytes: finalSnap.agentRssBytes,
    owned_rss_bytes: 0,
    compressed_bytes: finalSnap.compressedBytes,
    swap_bytes: finalSnap.swapUsedBytes,
    swap_gib: Math.round((finalSnap.swapUsedBytes / GIB) * 100) / 100,
    swap_mode: swapMode,
    swapouts_delta: swapoutsDelta,
    ...(finalSnap.swapSupported !== undefined ? { swap_supported: finalSnap.swapSupported } : {}),
    ...(finalSnap.compressedSupported !== undefined ? { compressed_supported: finalSnap.compressedSupported } : {}),
    ...(finalSnap.agentRssScope !== undefined ? { agent_rss_scope: finalSnap.agentRssScope } : {}),
    ...(reason ? { reason } : {}),
  };

  const text = formatResourceReport({ ...decision, safe, reason, swapMode, snapshot: finalSnap }, args.locale);
  return { result, text };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const args = parseResourceCliArgs(process.argv.slice(2));
    const { result, text } = runResourceCheck(args);
    console.log(args.json ? JSON.stringify(result) : text);
    if (args.check && !result.safe) {
      process.exit(75);
    }
  } catch (err) {
    console.error(`piaduct resources error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(75);
  }
}
