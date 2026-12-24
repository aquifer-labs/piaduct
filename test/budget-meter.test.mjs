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
  registerPiaductBudgetMeter,
} from "../extensions/budget-meter.ts";
import { defaultProfileConfig } from "../lib/profile-config.ts";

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

function budgetFixture(t, maxChars = 24_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-budget-"));
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PIADUCT_SPILL_DIR;
  process.env.PIADUCT_SPILL_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PIADUCT_SPILL_DIR;
    else process.env.PIADUCT_SPILL_DIR = previous;
  });
  const mount = (profileName = "demo") => {
    const handlers = new Map();
    registerPiaductBudgetMeter({
      on: (name, handler) => handlers.set(name, handler),
      registerCommand() {},
    }, { ...defaultProfileConfig(profileName), toolResultMaxChars: maxChars });
    return handlers;
  };
  const ctx = (id = "session-a") => ({ cwd, sessionManager: { getSessionId: () => id } });
  return { root, cwd, mount, ctx };
}

const toolOutput = (toolName, ...texts) => ({
  toolName, toolCallId: "call/1", input: {}, content: texts.map((text) => ({ type: "text", text })),
});
const contextSize = (result) => result.content.reduce((n, block) => n + (block.text?.length ?? 0), 0) +
  (JSON.stringify(result.structuredContent)?.length ?? 0);

test("budget spills largest blocks first and shares the limit with later MCP results", async (t) => {
  const { root, mount, ctx } = budgetFixture(t);
  const handlers = mount();
  const result = handlers.get("tool_result");
  const read = toolOutput("read", ...[22_000, 23_000, 21_000, 23_100, 23_200].map((n) => "x".repeat(n)));
  const compact = await result(read, ctx());
  assert.ok(compact && contextSize(compact) <= 24_000);
  const spill = compact.details.piaductOutput.spillPath;
  assert.ok(spill.startsWith(root + path.sep));
  if (process.platform !== "win32") assert.equal(fs.statSync(spill).mode & 0o777, 0o600);
  const stored = JSON.parse(fs.readFileSync(spill, "utf8"));
  assert.deepEqual(stored.blocks.map((block) => block.text.length), [23_200, 23_100, 23_000, 22_000]);

  const mcp = toolOutput("mcp__catalog__search", "m".repeat(100_000));
  const next = await result(mcp, ctx());
  assert.ok(contextSize(compact) + contextSize(next) <= 24_000);
  assert.equal(JSON.parse(fs.readFileSync(next.details.piaductOutput.spillPath)).blocks[0].text.length, 100_000);
});

test("MCP structured spills preserve errors, counts, pagination, and evidence IDs", async (t) => {
  const { mount, ctx } = budgetFixture(t);
  const info = {
    totalCount: 123, pagination: { nextCursor: "page-two", hasMore: true },
    evidence_ids: ["proof-123"], error: { code: "partial", message: "Some records unavailable" },
  };
  const event = {
    ...toolOutput("catalog/search", "partial results"),
    isError: true, details: { providerCode: 42 },
    structuredContent: { ...info, items: ["z".repeat(100_000)] },
  };
  const result = await mount().get("tool_result")(event, ctx());
  assert.ok(contextSize(result) <= 24_000);
  assert.deepEqual(result.structuredContent, info);
  assert.equal(result.details.providerCode, 42);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.details.piaductOutput.spillPath)).structuredContent,
    event.structuredContent);
});

test("spill cache reuses verified local reads and invalidates on mutations and scope changes", async (t) => {
  const { root, cwd, mount, ctx } = budgetFixture(t);
  fs.writeFileSync(path.join(cwd, "data.txt"), "test");
  fs.writeFileSync(path.join(cwd, ".env"), "test");
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "test");
  const handlers = mount();
  const bigRead = { ...toolOutput("read", "a".repeat(30_000)), input: { path: "data.txt" } };
  const run = async (event = bigRead, scope = ctx(), hooks = handlers) => {
    await hooks.get("turn_start")({}, scope);
    return (await hooks.get("tool_result")(event, scope)).details.piaductOutput.spillPath;
  };
  const first = await run();
  assert.equal(await run(), first);
  await handlers.get("tool_call")({ toolName: "write" }, ctx());
  const afterWrite = await run();
  assert.notEqual(afterWrite, first);
  const sessionB = await run(bigRead, ctx("session-b"));
  const otherBoundary = await run(bigRead, ctx(), mount("other"));
  assert.notEqual(path.dirname(sessionB), path.dirname(afterWrite));
  assert.notEqual(path.dirname(path.dirname(otherBoundary)), path.dirname(path.dirname(afterWrite)));
  for (const input of [{ path: ".env" }, { path: outside }]) {
    const event = { ...bigRead, input };
    assert.notEqual(await run(event), await run(event));
  }
  for (const name of ["bash", "catalog/approve", "catalog/update"]) {
    const event = toolOutput(name, "a".repeat(30_000));
    assert.notEqual(await run(event), await run(event));
  }
});
