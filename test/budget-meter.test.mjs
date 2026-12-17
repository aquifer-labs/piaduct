// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compactToolOutputText,
  formatMeterStatus,
  pruneOldScratchEntries,
  pruneOldSpillFiles,
} from "../extensions/budget-meter.ts";

test("spills oversized output to private file and preserves head + tail", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-spill-test-"));
  try {
    const big = "A".repeat(15_000) + "MIDDLE_SECRET_MARKER" + "Z".repeat(15_000);
    const res = compactToolOutputText(big, 10_000, spillDir, "call/1");

    assert.ok(res.spilledPath);
    assert.ok(fs.existsSync(res.spilledPath));
    assert.equal(fs.readFileSync(res.spilledPath, "utf8"), big);
    assert.ok(res.text.length < 11_000);
    assert.ok(res.text.startsWith("AAA"));
    assert.ok(res.text.endsWith("ZZZ"));
    assert.ok(!res.text.includes("MIDDLE_SECRET_MARKER"));
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("leaves small output untouched without creating spill files", () => {
  const spillDir = path.join(os.tmpdir(), "piaduct-spill-unused-test");
  const res = compactToolOutputText("hello world", 24_000, spillDir, "call-2");
  assert.equal(res.spilledPath, undefined);
  assert.equal(res.text, "hello world");
});

test("formats compact meter status string", () => {
  const now = 1_700_000_065_000;
  const line = formatMeterStatus(
    {
      turns: 4,
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 8800,
      costUsd: 0.042,
      startedAtMs: 1_700_000_000_000,
    },
    now,
  );
  assert.equal(line, "t:4 in:1200 out:350 cache:88% $0.042 1m05s");
});

test("pruneOldSpillFiles removes old logs and trims excess files while keeping newest", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-prune-test-"));
  try {
    const now = 1_700_100_000_000;
    const oldFile = path.join(spillDir, "old.log");
    const mid1 = path.join(spillDir, "mid1.log");
    const mid2 = path.join(spillDir, "mid2.log");
    const newest = path.join(spillDir, "newest.log");
    const keepTxt = path.join(spillDir, "notes.txt");

    for (const f of [oldFile, mid1, mid2, newest, keepTxt]) {
      fs.writeFileSync(f, "data", "utf8");
    }
    fs.utimesSync(oldFile, new Date(now - 72 * 3600_000), new Date(now - 72 * 3600_000));
    fs.utimesSync(mid1, new Date(now - 10_000), new Date(now - 10_000));
    fs.utimesSync(mid2, new Date(now - 5_000), new Date(now - 5_000));
    fs.utimesSync(newest, new Date(now - 1_000), new Date(now - 1_000));

    const deleted = pruneOldSpillFiles(spillDir, { maxAgeMs: 48 * 3600_000, maxFiles: 2, nowMs: now });
    assert.equal(deleted, 2);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(mid1), false);
    assert.equal(fs.existsSync(mid2), true);
    assert.equal(fs.existsSync(newest), true);
    assert.equal(fs.existsSync(keepTxt), true);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("pruneOldScratchEntries removes old entries inside piaduct/scratch and refuses unsafe paths", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-scratch-test-"));
  const safeScratch = path.join(base, "piaduct", "scratch");
  const outsideDir = path.join(base, "other", "scratch");
  try {
    fs.mkdirSync(path.join(safeScratch, "old-dir"), { recursive: true });
    fs.writeFileSync(path.join(safeScratch, "old-dir", "tmp.txt"), "old", "utf8");
    fs.mkdirSync(path.join(safeScratch, "fresh-dir"), { recursive: true });
    fs.writeFileSync(path.join(safeScratch, "fresh-dir", "tmp.txt"), "fresh", "utf8");
    fs.writeFileSync(path.join(safeScratch, "old.txt"), "old-file", "utf8");
    fs.mkdirSync(path.join(outsideDir, "must-stay"), { recursive: true });

    const now = 1_700_200_000_000;
    const oldTime = new Date(now - 72 * 3600_000);
    const freshTime = new Date(now - 10_000);
    fs.utimesSync(path.join(safeScratch, "old-dir"), oldTime, oldTime);
    fs.utimesSync(path.join(safeScratch, "old.txt"), oldTime, oldTime);
    fs.utimesSync(path.join(safeScratch, "fresh-dir"), freshTime, freshTime);
    fs.utimesSync(path.join(outsideDir, "must-stay"), oldTime, oldTime);

    assert.equal(pruneOldScratchEntries(outsideDir, { nowMs: now }), 0);
    assert.equal(pruneOldScratchEntries("/tmp", { nowMs: now }), 0);
    assert.equal(fs.existsSync(path.join(outsideDir, "must-stay")), true);

    const deleted = pruneOldScratchEntries(safeScratch, { nowMs: now });
    assert.equal(deleted, 2);
    assert.equal(fs.existsSync(path.join(safeScratch, "old-dir")), false);
    assert.equal(fs.existsSync(path.join(safeScratch, "old.txt")), false);
    assert.equal(fs.existsSync(path.join(safeScratch, "fresh-dir")), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
