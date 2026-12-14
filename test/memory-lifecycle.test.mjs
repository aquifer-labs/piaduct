// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildAnchorSetArgs, runArtesianCommand } from "../extensions/memory-lifecycle.ts";

test("formats compact anchor set arguments", () => {
  const args = buildAnchorSetArgs({
    profileName: "personal",
    cwd: "/workspace/project",
    modelLabel: "google-ai-ultra/gemini-4-neon",
    summaryHint: "Implement Piaduct MVP extensions",
    configPath: "/tmp/artesian.toml",
  });
  assert.deepEqual(args.slice(0, 4), ["memory", "anchor", "set", "--current-task"]);
  assert.match(args[4], /profile=personal/);
  assert.match(args[4], /model=google-ai-ultra\/gemini-4-neon/);
  assert.equal(args[5], "--next-step");
  assert.match(args[6], /Implement Piaduct MVP extensions/);
  assert.deepEqual(args.slice(7), ["--config", "/tmp/artesian.toml"]);
});

test("returns non-fatal structured failure when artesian binary is missing", async () => {
  const res = await runArtesianCommand("nonexistent-artesian-binary-xyz", ["memory", "anchor", "get"], 1000);
  assert.equal(res.ok, false);
  assert.equal(res.stdout, "");
  assert.ok(res.error && res.error.length > 0);
});
