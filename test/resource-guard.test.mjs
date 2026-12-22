// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseDarwinMemoryStats } from "../lib/platform/darwin.ts";
import { parseLinuxMemoryStats } from "../lib/platform/linux.ts";
import { collectGenericOsMemorySnapshot } from "../lib/platform/types.ts";
import { win32PlatformAdapter } from "../lib/platform/win32.ts";
import {
  computeAgentTreeRss,
  evaluateResourceAdmission,
  formatResourceReport,
  GIB,
  MIB,
} from "../lib/resource-guard.ts";

const SAMPLE_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    11000.
Pages active:                                 450000.
Pages inactive:                               450000.
Pages speculative:                               700.
Pages throttled:                                   0.
Pages wired down:                             250000.
Pages purgeable:                               30000.
Pages occupied by compressor:                 350000.
Pageouts:                                      17353.
Swapouts:                                      68100.
`;

test("parseDarwinMemoryStats uses XNU pressure level, reclaimable RAM, and agent tree RSS", () => {
  const psRaw = [
    "  100     1 409600 /Applications/Orca.app/Contents/MacOS/Orca",
    "  101   100 1048576 /usr/local/bin/pi",
    "  200     1 2097152 /Applications/Safari.app/Contents/MacOS/Safari",
  ].join("\n");

  const snap = parseDarwinMemoryStats({
    pressureRaw: "1\n",
    memsizeRaw: String(24 * GIB),
    swapusageRaw: "total = 2048.00M  used = 1056.00M  free = 992.00M  (encrypted)",
    vmStatRaw: SAMPLE_VM_STAT,
    psRaw,
  });

  assert.equal(snap.platform, "darwin");
  assert.equal(snap.pressureLevel, 1);
  assert.equal(snap.swapouts, 68100);
  assert.ok(snap.availablePercent >= 25 && snap.availablePercent <= 40);
  assert.equal(snap.agentCount, 2);
  // Safari is NOT an agent tree
  assert.equal(snap.agentRssBytes, (409600 + 1048576) * 1024);

  // Kernel kern.memorystatus_level overrides raw vm_stat fallback to match macOS memory_pressure.
  const kernelSnap = parseDarwinMemoryStats({
    pressureRaw: "2\n",
    memsizeRaw: String(24 * GIB),
    swapusageRaw: "total = 4096.00M  used = 3410.00M  free = 686.00M  (encrypted)",
    vmStatRaw: SAMPLE_VM_STAT,
    memorystatusLevelRaw: "40\n",
    psRaw,
  });
  assert.equal(kernelSnap.availablePercent, 40);
  assert.equal(kernelSnap.pressureLevel, 2);

  const ok = evaluateResourceAdmission({ snapshot: snap, swapoutsDelta: 0 });
  assert.equal(ok.safe, true);
  assert.equal(ok.swapMode, "idle_1g_2g");

  // XNU WARN (level=2) with healthy RAM and zero fresh swapouts passes admission.
  const warnAllowed = evaluateResourceAdmission({
    snapshot: kernelSnap,
    swapoutsDelta: 0,
  });
  assert.equal(warnAllowed.safe, true);

  // XNU WARN (level=2) with active swapouts fails closed.
  const warnSwapBlocked = evaluateResourceAdmission({
    snapshot: kernelSnap,
    swapoutsDelta: 3,
  });
  assert.equal(warnSwapBlocked.safe, false);
  assert.equal(warnSwapBlocked.reason, "active_swapouts");

  // XNU CRITICAL (level=4) always hard-blocks.
  const critBlocked = evaluateResourceAdmission({
    snapshot: { ...snap, pressureLevel: 4 },
    swapoutsDelta: 0,
  });
  assert.equal(critBlocked.safe, false);
  assert.equal(critBlocked.reason, "pressure");

  // Worker mode uses a lighter 10% floor.
  const workerOk = evaluateResourceAdmission({
    snapshot: { ...snap, availablePercent: 12 },
    mode: "worker",
    swapoutsDelta: 0,
  });
  assert.equal(workerOk.safe, true);
  const workerBlocked = evaluateResourceAdmission({
    snapshot: { ...snap, availablePercent: 8 },
    mode: "worker",
    swapoutsDelta: 0,
  });
  assert.equal(workerBlocked.safe, false);
  assert.equal(workerBlocked.reason, "low_free");

  // Heavy mode raises floor to 25% when swap exceeds 16 GiB.
  const extremeSwapBlocked = evaluateResourceAdmission({
    snapshot: { ...snap, swapUsedBytes: 17 * GIB, availablePercent: 20 },
    mode: "heavy",
    swapoutsDelta: 0,
  });
  assert.equal(extremeSwapBlocked.safe, false);
  assert.equal(extremeSwapBlocked.reason, "low_free");

  const swapoutBlocked = evaluateResourceAdmission({
    snapshot: snap,
    swapoutsDelta: 5,
  });
  assert.equal(swapoutBlocked.safe, false);
  assert.equal(swapoutBlocked.reason, "active_swapouts");

  const rssBlocked = evaluateResourceAdmission({
    snapshot: { ...snap, agentRssBytes: 12 * GIB },
    swapoutsDelta: 0,
  });
  assert.equal(rssBlocked.safe, false);
  assert.equal(rssBlocked.reason, "agent_rss");

  const ruMsg = formatResourceReport(critBlocked, "ru");
  assert.match(ruMsg, /БЛОК/);
  assert.match(ruMsg, /давление памяти ОС/);
});

test("resource-cli evaluates stability checks and emits compatible JSON", async () => {
  const { parseResourceCliArgs, runResourceCheck } = await import("../lib/resource-cli.ts");
  const args = parseResourceCliArgs(["--check", "--mode", "heavy", "--json"]);
  let calls = 0;
  const { result } = runResourceCheck(args, {
    sleep: () => {},
    sample: () => {
      calls++;
      return {
        platform: "darwin",
        totalBytes: 24 * GIB,
        availableBytes: Math.round(0.4 * 24 * GIB),
        availablePercent: 40,
        pressureLevel: 2,
        swapUsedBytes: 3.3 * GIB,
        swapTotalBytes: 4 * GIB,
        compressedBytes: 9 * GIB,
        swapouts: 1000,
        pageouts: 10,
        agentRssBytes: 4 * GIB,
        agentCount: 10,
      };
    },
  });
  assert.equal(calls, 3);
  assert.equal(result.safe, true);
  assert.equal(result.free_percent, 40);
  assert.equal(result.available_percent, 40);
  assert.equal(result.pressure_level, 2);
  assert.equal(result.swap_mode, "stable_4s");
  assert.equal(result.swapouts_delta, 0);

  const workerArgs = parseResourceCliArgs(["--check", "--mode", "worker", "--json"]);
  const wRes = runResourceCheck(workerArgs, {
    sleep: () => { throw new Error("worker mode must not sleep"); },
    sample: () => ({
      platform: "darwin",
      totalBytes: 24 * GIB,
      availableBytes: Math.round(0.12 * 24 * GIB),
      availablePercent: 12,
      pressureLevel: 2,
      swapUsedBytes: 3 * GIB,
      swapTotalBytes: 4 * GIB,
      compressedBytes: 8 * GIB,
      swapouts: 1000,
      pageouts: 10,
      agentRssBytes: 4 * GIB,
      agentCount: 10,
    }),
  });
  assert.equal(wRes.result.safe, true);
  assert.equal(wRes.result.mode, "worker");
});

test("parseLinuxMemoryStats parses /proc/meminfo, PSI memory pressure, and /proc/vmstat", () => {
  const meminfoRaw = [
    "MemTotal:       32768000 kB",
    "MemFree:         2000000 kB",
    "MemAvailable:   16384000 kB",
    "SwapTotal:       8388608 kB",
    "SwapFree:        8000000 kB",
  ].join("\n");
  const psiRaw = "some avg10=0.40 avg60=0.20 avg300=0.10 total=100\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
  const vmstatRaw = "pgpgout 500\npswpout 12\n";

  const snap = parseLinuxMemoryStats({ meminfoRaw, psiRaw, vmstatRaw });
  assert.equal(snap.platform, "linux");
  assert.equal(snap.pressureLevel, 1);
  assert.equal(snap.availablePercent, 50);
  assert.equal(snap.swapouts, 12);

  const highPsi = parseLinuxMemoryStats({
    meminfoRaw,
    psiRaw: "some avg10=12.50 avg60=5.00 avg300=1.00 total=999\nfull avg10=1.50 avg60=0.50 avg300=0.10 total=50\n",
  });
  assert.equal(highPsi.pressureLevel, 2);
});

test("computeAgentTreeRss walks child descendants accurately", () => {
  const psRaw = [
    " 10 1 1000 /Applications/Antigravity.app/Contents/MacOS/Antigravity",
    " 11 10 2000 node helper",
    " 12 11 500 python3 worker",
  ].join("\n");
  const res = computeAgentTreeRss(psRaw);
  assert.equal(res.count, 3);
  assert.equal(res.rssBytes, 3500 * 1024);
});

test("win32 memory snapshot marks unsupported counters unavailable and reports Pi process RSS honestly", async () => {
  const winSnap = win32PlatformAdapter.collectMemorySnapshot();
  assert.equal(winSnap.platform, "win32");
  assert.equal(winSnap.swapSupported, false);
  assert.equal(winSnap.compressedSupported, false);
  assert.equal(winSnap.agentRssScope, "process");
  assert.equal(winSnap.agentCount, 1);
  assert.ok(winSnap.agentRssBytes > 0);

  const snap = collectGenericOsMemorySnapshot("win32", { processRssBytes: 150 * MIB });
  const decision = evaluateResourceAdmission({ snapshot: snap, swapoutsDelta: 0 });
  const enReport = formatResourceReport(decision, "en");
  assert.match(enReport, /Swap: unavailable/);
  assert.doesNotMatch(enReport, /Swap: 0\.00 \/ 0\.00 GiB/);
  assert.doesNotMatch(enReport, /Compressor:/);
  assert.match(enReport, /Pi process RSS: 0\.15 GiB \(current process only\)/);
  assert.doesNotMatch(enReport, /Agent tree RSS: 0\.00 GiB \(0 procs\)/);

  const ruReport = formatResourceReport(decision, "ru");
  assert.match(ruReport, /Swap: недоступно/);
  assert.match(ruReport, /Pi process RSS: 0\.15 GiB \(только текущий процесс\)/);

  const noRssSnap = collectGenericOsMemorySnapshot("win32", { processRssBytes: 0 });
  assert.equal(noRssSnap.agentRssScope, "unavailable");
  assert.equal(noRssSnap.agentCount, 0);
  const noRssReport = formatResourceReport(evaluateResourceAdmission({ snapshot: noRssSnap }), "en");
  assert.match(noRssReport, /Agent tree RSS: unavailable/);

  // Admission thresholds remain unchanged
  const lowFree = evaluateResourceAdmission({
    snapshot: { ...snap, pressureLevel: 1, availablePercent: 10 },
    mode: "heavy",
    swapoutsDelta: 0,
  });
  assert.equal(lowFree.safe, false);
  assert.equal(lowFree.reason, "low_free");

  // resource-cli JSON surfaces capability metadata
  const { parseResourceCliArgs, runResourceCheck } = await import("../lib/resource-cli.ts");
  const { result } = runResourceCheck(parseResourceCliArgs(["--json"]), { sample: () => snap });
  assert.equal(result.swap_supported, false);
  assert.equal(result.compressed_supported, false);
  assert.equal(result.agent_rss_scope, "process");
});
