// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseDarwinMemoryStats } from "../lib/platform/darwin.ts";
import { parseLinuxMemoryStats } from "../lib/platform/linux.ts";
import {
  computeAgentTreeRss,
  evaluateResourceAdmission,
  formatResourceReport,
  GIB,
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

  const ok = evaluateResourceAdmission({ snapshot: snap, swapoutsDelta: 0 });
  assert.equal(ok.safe, true);
  assert.equal(ok.swapMode, "idle_1g_2g");

  const warnBlocked = evaluateResourceAdmission({
    snapshot: { ...snap, pressureLevel: 2 },
    swapoutsDelta: 0,
  });
  assert.equal(warnBlocked.safe, false);
  assert.equal(warnBlocked.reason, "pressure");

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

  const ruMsg = formatResourceReport(warnBlocked, "ru");
  assert.match(ruMsg, /БЛОК/);
  assert.match(ruMsg, /давление памяти ОС/);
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
