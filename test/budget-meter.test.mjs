// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compactToolOutputText, formatMeterStatus } from "../extensions/budget-meter.ts";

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
