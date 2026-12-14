// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import { evaluateToolCall, loadDenyOverlays } from "../extensions/guardrails.ts";

test("blocks destructive bash commands targeting protected paths", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  cfg.protectedPaths = ["/tmp/protected-vault/data"];

  const blocked = evaluateToolCall({
    toolName: "bash",
    input: { command: "rm -rf /tmp/protected-vault/data/photos" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(blocked.block, true);

  const allowed = evaluateToolCall({
    toolName: "bash",
    input: { command: "ls -la /tmp/protected-vault/data" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(allowed.block, false);
});

test("blocks route change when blockRouteChange is enabled", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  cfg.blockRouteChange = true;

  const blocked = evaluateToolCall({
    toolName: "bash",
    input: { command: "sudo route change 10.0.0.0/8 192.168.1.1" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(blocked.block, true);

  const allowed = evaluateToolCall({
    toolName: "bash",
    input: { command: "route add -net 10.0.0.0/8 192.168.1.1" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(allowed.block, false);
});

test("loads external deny-overlay JSON and blocks matching commands", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-guard-test-"));
  try {
    const overlayFile = path.join(tmpDir, "deny.json");
    fs.writeFileSync(
      overlayFile,
      JSON.stringify({
        permissions: {
          deny: ["Bash(git push --force:*)", "Bash(DROP TABLE:*)"],
        },
      }),
    );

    const { rules, warnings } = loadDenyOverlays([overlayFile]);
    assert.equal(warnings.length, 0);
    assert.equal(rules.length, 2);

    const cfg = defaultProfileConfig("corp", "corporate");
    const hit = evaluateToolCall({
      toolName: "bash",
      input: { command: "git push --force origin main" },
      config: cfg,
      denyRules: rules,
    });
    assert.equal(hit.block, true);

    const safe = evaluateToolCall({
      toolName: "bash",
      input: { command: "git status -sb" },
      config: cfg,
      denyRules: rules,
    });
    assert.equal(safe.block, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("blocks tool execution when a blocked provider is manually active", () => {
  const cfg = defaultProfileConfig("corp", "corporate");
  const res = evaluateToolCall({
    toolName: "read",
    input: { path: "README.md" },
    activeProvider: "google-ai-ultra",
    config: cfg,
    denyRules: [],
  });
  assert.equal(res.block, true);
});
